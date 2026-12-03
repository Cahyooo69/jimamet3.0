import { DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useState } from 'react';
import { useFonts } from 'expo-font';
import { Feather } from '@expo/vector-icons';
import {
  Poppins_400Regular,
  Poppins_500Medium,
  Poppins_600SemiBold,
  Poppins_700Bold,
} from '@expo-google-fonts/poppins';

import Colors from '@/constants/Colors';
import { AppDialogProvider } from '@/components/AppDialog';
import { getAuthToken, apiGetMe, apiLogout, onAuthStateChange, onUnauthorized } from '@/lib/api';

export { ErrorBoundary } from 'expo-router';

export const unstable_settings = {
  anchor: '(tabs)',
};

const AppTheme = {
  ...DefaultTheme,
  colors: {
    ...DefaultTheme.colors,
    primary: Colors.primary,
    background: Colors.surface,
    card: Colors.surfaceCard,
    text: Colors.text,
    border: Colors.border,
  },
};

SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const [fontsLoaded, fontError] = useFonts({
    ...Feather.font,
    Poppins_400Regular,
    Poppins_500Medium,
    Poppins_600SemiBold,
    Poppins_700Bold,
  });
  const [isReady, setIsReady] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  useEffect(() => {
    const unsubAuth = onAuthStateChange((authed) => {
      setIsAuthenticated(authed);
    });
    const unsubUnauth = onUnauthorized(() => {
      setIsAuthenticated(false);
    });
    return () => {
      unsubAuth();
      unsubUnauth();
    };
  }, []);

  useEffect(() => {
    let active = true;

    async function bootstrapAuth() {
      try {
        const token = await getAuthToken();
        if (!active) return;
        const authed = Boolean(token);
        setIsAuthenticated(authed);
        if (authed) {
          // Validate stored token in background; 401 triggers onUnauthorized, nutritionist tokens are evicted
          apiGetMe()
            .then((res) => {
              const role = res?.data?.role;
              if (res?.ok && (role === 'nutritionist' || role === 'ahli_gizi')) {
                apiLogout().catch(() => {});
              }
            })
            .catch(() => {});
        }
      } catch (e) {
        console.warn('Auth check error:', e);
      } finally {
        if (active) {
          setIsReady(true);
        }
      }
    }

    bootstrapAuth();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (isReady && (fontsLoaded || fontError)) {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [isReady, fontsLoaded, fontError]);

  if (!isReady || (!fontsLoaded && !fontError)) {
    return null;
  }

  return (
    <ThemeProvider value={AppTheme}>
      <AppDialogProvider>
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Protected guard={isAuthenticated}>
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          </Stack.Protected>
          <Stack.Protected guard={!isAuthenticated}>
            <Stack.Screen name="(auth)/login" options={{ headerShown: false }} />
          </Stack.Protected>
        </Stack>
      </AppDialogProvider>
    </ThemeProvider>
  );
}

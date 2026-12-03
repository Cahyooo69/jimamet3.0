import { useState, useEffect, useRef, type ComponentRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Image,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Colors, { Fonts } from '@/constants/Colors';
import { PrimaryButton } from '@/components/PrimaryButton';
import { KeyboardAwareScrollView, notifyKeyboardInputFocused } from '@/components/KeyboardAwareScrollView';
import { AnimatedSegmentedTabs, AnimatedSwitchPanel } from '@/components/AnimatedSegmentedTabs';
import { AppModal } from '@/components/AppModal';
import {
  IS_DEV_MODE,
  apiLogin,
  apiRegister,
  getActiveHost,
  setActiveHost,
  HOST_CANDIDATES,
} from '@/lib/api';

const AUTH_TABS = [
  { key: 'login', label: 'Masuk' },
  { key: 'register', label: 'Daftar' },
] as const;

export default function AuthScreen() {
  const insets = useSafeAreaInsets();
  const [activeTab, setActiveTab] = useState<'login' | 'register'>('login');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [currentHost, setCurrentHost] = useState(getActiveHost());
  const [showHostModal, setShowHostModal] = useState(false);
  const [customHostInput, setCustomHostInput] = useState(getActiveHost());

  const loginPassRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regEmailRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regUserRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regPassRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regConfirmRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regAgeRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regHeightRef = useRef<ComponentRef<typeof TextInput>>(null);
  const regWeightRef = useRef<ComponentRef<typeof TextInput>>(null);

  // Dev builds silently discover a reachable LAN host on mount
  useEffect(() => {
    if (!IS_DEV_MODE || process.env.EXPO_PUBLIC_API_URL?.trim()) return;
    let cancelled = false;

    const probeDevHost = async () => {
      const target = getActiveHost();
      const candidates = [target, ...HOST_CANDIDATES.filter((h) => h !== target)];
      for (const host of candidates) {
        if (cancelled) return;
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1500);
          const res = await fetch(`http://${host}:8000/api/health/`, { signal: controller.signal });
          clearTimeout(timer);
          if (res.ok && !cancelled) {
            if (host !== target) {
              setActiveHost(host);
              setCurrentHost(host);
            }
            return;
          }
        } catch {}
      }
    };

    void probeDevHost();
    return () => {
      cancelled = true;
    };
  }, []);

  const [loginForm, setLoginForm] = useState({ username: '', password: '' });

  const [registerForm, setRegisterForm] = useState({
    full_name: '',
    email: '',
    username: '',
    password: '',
    confirmPassword: '',
    age: '',
    weight: '',
    height: '',
    activity_level: 'moderate',
  });

  const switchTab = (tab: 'login' | 'register') => {
    setActiveTab(tab);
    setError('');
    setSuccess('');
    setFocusedField(null);
  };

  const handleLogin = async () => {
    if (!loginForm.username.trim() || !loginForm.password) {
      setError('Harap isi username dan password.');
      return;
    }
    setError('');
    setIsLoading(true);

    try {
      const { ok, data } = await apiLogin({
        username: loginForm.username.trim(),
        password: loginForm.password,
      });
      if (ok) {
        setSuccess('Berhasil masuk...');
      } else {
        setError(data?.error || data?.detail || 'Username atau password salah.');
      }
    } catch {
      setError(
        IS_DEV_MODE
          ? `Tidak dapat terhubung ke server (${currentHost}:8000). Pastikan HP & Laptop di jaringan yang sama.`
          : 'Tidak dapat terhubung ke server. Periksa koneksi internet Anda.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleRegister = async () => {
    if (!registerForm.full_name.trim() || !registerForm.email.trim() || !registerForm.username.trim() || !registerForm.password) {
      setError('Harap isi semua kolom wajib.');
      return;
    }
    if (registerForm.password !== registerForm.confirmPassword) {
      setError('Konfirmasi password tidak cocok.');
      return;
    }
    if (registerForm.password.length < 8) {
      setError('Password minimal 8 karakter.');
      return;
    }

    setError('');
    setIsLoading(true);

    try {
      const parseOptionalNum = (raw: string, integer = false): number | undefined => {
        const cleaned = raw.trim().replace(',', '.');
        if (!cleaned) return undefined;
        const val = integer ? parseInt(cleaned, 10) : parseFloat(cleaned);
        return Number.isFinite(val) && val > 0 ? val : undefined;
      };

      const { ok, data } = await apiRegister({
        full_name: registerForm.full_name.trim(),
        email: registerForm.email.trim(),
        username: registerForm.username.trim(),
        password: registerForm.password,
        age: parseOptionalNum(registerForm.age, true),
        weight: parseOptionalNum(registerForm.weight),
        height: parseOptionalNum(registerForm.height),
        activity_level: registerForm.activity_level,
      });

      if (ok) {
        setSuccess('Akun berhasil dibuat...');
      } else {
        setError(data?.error || data?.detail || 'Pendaftaran gagal. Periksa kembali data Anda.');
      }
    } catch {
      setError(
        IS_DEV_MODE
          ? `Tidak dapat terhubung ke server (${currentHost}:8000). Pastikan HP & Laptop di jaringan yang sama.`
          : 'Tidak dapat terhubung ke server. Periksa koneksi internet Anda.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleFocus = (name: string) => {
    setFocusedField(name);
    notifyKeyboardInputFocused();
  };

  const fieldStyle = (name: string) => [
    styles.inputBox,
    focusedField === name && styles.inputBoxFocused,
  ];

  return (
    <View style={styles.screen}>
      <KeyboardAwareScrollView
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingTop: Math.max(insets.top + 20, 44),
            paddingBottom: Math.max(insets.bottom + 28, 36),
          },
        ]}
        showsVerticalScrollIndicator={false}
        extraScrollHeight={36}
      >
        <View style={styles.brandRow}>
          <Image
            source={require('@/assets/images/jimamet-logo.png')}
            style={styles.logoImage}
            resizeMode="contain"
            accessibilityLabel="Logo Jimamet"
          />
          <Text style={styles.brandWordmark}>Jimamet</Text>
        </View>

        <View style={styles.headingBlock}>
          <Text style={styles.heading}>
            {activeTab === 'login' ? 'Masuk' : 'Buat akun'}
          </Text>
          <Text style={styles.subheading}>
            {activeTab === 'login'
              ? 'Lanjutkan catatan nutrisi harian Anda.'
              : 'Lengkapi data akun untuk mulai memantau asupan harian.'}
          </Text>
        </View>

        <AnimatedSegmentedTabs
          items={AUTH_TABS}
          activeKey={activeTab}
          onChange={switchTab}
          style={styles.tabSwitcher}
        />

        {error ? (
          <View style={styles.errorBox} accessibilityRole="alert">
            <Feather name="alert-circle" size={16} color={Colors.error} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}

        {success ? (
          <View style={styles.successBox} accessibilityRole="alert">
            <Feather name="check-circle" size={16} color={Colors.primary} />
            <Text style={styles.successText}>{success}</Text>
          </View>
        ) : null}

        <AnimatedSwitchPanel activeKey={activeTab}>
          {activeTab === 'login' ? (
            <View style={styles.formStack}>
              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Username</Text>
                <View style={fieldStyle('login_username')}>
                  <TextInput
                    style={styles.input}
                    placeholder="Masukkan username"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Username"
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="next"
                    onFocus={() => handleFocus('login_username')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => loginPassRef.current?.focus()}
                    value={loginForm.username}
                    onChangeText={(val) => setLoginForm({ ...loginForm, username: val })}
                  />
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Password</Text>
                <View style={fieldStyle('login_password')}>
                  <TextInput
                    ref={loginPassRef}
                    style={styles.input}
                    placeholder="Masukkan password"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Password"
                    secureTextEntry={!showPassword}
                    returnKeyType="done"
                    onFocus={() => handleFocus('login_password')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={handleLogin}
                    value={loginForm.password}
                    onChangeText={(val) => setLoginForm({ ...loginForm, password: val })}
                  />
                  <TouchableOpacity
                    onPress={() => setShowPassword((v) => !v)}
                    style={styles.eyeButton}
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Sembunyikan password' : 'Tampilkan password'}
                  >
                    <Feather name={showPassword ? 'eye-off' : 'eye'} size={18} color={Colors.textMuted} />
                  </TouchableOpacity>
                </View>
              </View>

              <PrimaryButton
                label="Masuk"
                onPress={handleLogin}
                loading={isLoading}
                style={styles.submitBtn}
              />
            </View>
          ) : (
            <View style={styles.formStack}>
              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Nama Lengkap</Text>
                <View style={fieldStyle('reg_name')}>
                  <TextInput
                    style={styles.input}
                    placeholder="Nama lengkap Anda"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Nama Lengkap"
                    returnKeyType="next"
                    onFocus={() => handleFocus('reg_name')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => regEmailRef.current?.focus()}
                    value={registerForm.full_name}
                    onChangeText={(val) => setRegisterForm({ ...registerForm, full_name: val })}
                  />
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Email</Text>
                <View style={fieldStyle('reg_email')}>
                  <TextInput
                    ref={regEmailRef}
                    style={styles.input}
                    placeholder="nama@email.com"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Email"
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="next"
                    onFocus={() => handleFocus('reg_email')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => regUserRef.current?.focus()}
                    value={registerForm.email}
                    onChangeText={(val) => setRegisterForm({ ...registerForm, email: val })}
                  />
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Username</Text>
                <View style={fieldStyle('reg_user')}>
                  <TextInput
                    ref={regUserRef}
                    style={styles.input}
                    placeholder="Pilih username"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Username"
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="next"
                    onFocus={() => handleFocus('reg_user')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => regPassRef.current?.focus()}
                    value={registerForm.username}
                    onChangeText={(val) => setRegisterForm({ ...registerForm, username: val })}
                  />
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Password</Text>
                <View style={fieldStyle('reg_pass')}>
                  <TextInput
                    ref={regPassRef}
                    style={styles.input}
                    placeholder="Minimal 8 karakter"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Password"
                    secureTextEntry={!showPassword}
                    returnKeyType="next"
                    onFocus={() => handleFocus('reg_pass')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => regConfirmRef.current?.focus()}
                    value={registerForm.password}
                    onChangeText={(val) => setRegisterForm({ ...registerForm, password: val })}
                  />
                  <TouchableOpacity
                    onPress={() => setShowPassword((v) => !v)}
                    style={styles.eyeButton}
                    accessibilityRole="button"
                    accessibilityLabel={showPassword ? 'Sembunyikan password' : 'Tampilkan password'}
                  >
                    <Feather name={showPassword ? 'eye-off' : 'eye'} size={18} color={Colors.textMuted} />
                  </TouchableOpacity>
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Konfirmasi Password</Text>
                <View style={fieldStyle('reg_confirm')}>
                  <TextInput
                    ref={regConfirmRef}
                    style={styles.input}
                    placeholder="Ulangi password"
                    placeholderTextColor={Colors.textMuted}
                    accessibilityLabel="Konfirmasi Password"
                    secureTextEntry={!showPassword}
                    returnKeyType="next"
                    onFocus={() => handleFocus('reg_confirm')}
                    onBlur={() => setFocusedField(null)}
                    onSubmitEditing={() => regAgeRef.current?.focus()}
                    value={registerForm.confirmPassword}
                    onChangeText={(val) => setRegisterForm({ ...registerForm, confirmPassword: val })}
                  />
                </View>
              </View>

              <View style={styles.optionalSection}>
                <Text style={styles.optionalTitle}>Data tubuh (opsional)</Text>
                <View style={styles.metricsRow}>
                  <View style={styles.metricCol}>
                    <Text style={styles.label}>Usia</Text>
                    <View style={[styles.inputBox, styles.metricInputBox, focusedField === 'reg_age' && styles.inputBoxFocused]}>
                      <TextInput
                        ref={regAgeRef}
                        style={styles.input}
                        placeholder="25"
                        placeholderTextColor={Colors.textMuted}
                        accessibilityLabel="Usia dalam tahun"
                        keyboardType="number-pad"
                        returnKeyType="next"
                        onFocus={() => handleFocus('reg_age')}
                        onBlur={() => setFocusedField(null)}
                        onSubmitEditing={() => regHeightRef.current?.focus()}
                        value={registerForm.age}
                        onChangeText={(val) => setRegisterForm({ ...registerForm, age: val })}
                      />
                      <Text style={styles.unitText}>thn</Text>
                    </View>
                  </View>

                  <View style={styles.metricCol}>
                    <Text style={styles.label}>Tinggi</Text>
                    <View style={[styles.inputBox, styles.metricInputBox, focusedField === 'reg_height' && styles.inputBoxFocused]}>
                      <TextInput
                        ref={regHeightRef}
                        style={styles.input}
                        placeholder="170"
                        placeholderTextColor={Colors.textMuted}
                        accessibilityLabel="Tinggi badan dalam sentimeter"
                        keyboardType="decimal-pad"
                        returnKeyType="next"
                        onFocus={() => handleFocus('reg_height')}
                        onBlur={() => setFocusedField(null)}
                        onSubmitEditing={() => regWeightRef.current?.focus()}
                        value={registerForm.height}
                        onChangeText={(val) => setRegisterForm({ ...registerForm, height: val })}
                      />
                      <Text style={styles.unitText}>cm</Text>
                    </View>
                  </View>

                  <View style={styles.metricCol}>
                    <Text style={styles.label}>Berat</Text>
                    <View style={[styles.inputBox, styles.metricInputBox, focusedField === 'reg_weight' && styles.inputBoxFocused]}>
                      <TextInput
                        ref={regWeightRef}
                        style={styles.input}
                        placeholder="65"
                        placeholderTextColor={Colors.textMuted}
                        accessibilityLabel="Berat badan dalam kilogram"
                        keyboardType="decimal-pad"
                        returnKeyType="done"
                        onFocus={() => handleFocus('reg_weight')}
                        onBlur={() => setFocusedField(null)}
                        onSubmitEditing={handleRegister}
                        value={registerForm.weight}
                        onChangeText={(val) => setRegisterForm({ ...registerForm, weight: val })}
                      />
                      <Text style={styles.unitText}>kg</Text>
                    </View>
                  </View>
                </View>
              </View>

              <PrimaryButton
                label="Daftar"
                onPress={handleRegister}
                loading={isLoading}
                style={styles.submitBtn}
              />
            </View>
          )}
        </AnimatedSwitchPanel>

        {IS_DEV_MODE && (
          <TouchableOpacity
            onPress={() => {
              setCustomHostInput(getActiveHost());
              setShowHostModal(true);
            }}
            style={styles.devHostBtn}
            accessibilityRole="button"
            accessibilityLabel="Ubah alamat IP server backend"
          >
            <Feather name="server" size={13} color={Colors.textMuted} />
            <Text style={styles.devHostText}>Dev API: {currentHost}:8000</Text>
          </TouchableOpacity>
        )}
      </KeyboardAwareScrollView>

      {IS_DEV_MODE && (
        <AppModal
          visible={showHostModal}
          onClose={() => setShowHostModal(false)}
          backdropAccessibilityLabel="Tutup pengaturan server"
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Server Backend (Dev)</Text>
            <Text style={styles.modalSubtitle}>
              Pilih atau masukkan IP laptop saat berpindah Wi-Fi atau hotspot.
            </Text>

            <TextInput
              style={styles.modalInput}
              value={customHostInput}
              onChangeText={setCustomHostInput}
              placeholder="Contoh: 192.168.137.6"
              placeholderTextColor={Colors.textMuted}
              accessibilityLabel="Alamat IP server backend"
              autoCapitalize="none"
              autoCorrect={false}
            />

            <View style={styles.hostChips}>
              {HOST_CANDIDATES.map((h) => {
                const selected = customHostInput === h;
                return (
                  <TouchableOpacity
                    key={h}
                    onPress={() => setCustomHostInput(h)}
                    style={[styles.hostChip, selected && styles.hostChipActive]}
                    accessibilityRole="button"
                  >
                    <Text style={[styles.hostChipText, selected && styles.hostChipTextActive]}>{h}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.modalActions}>
              <TouchableOpacity
                onPress={() => setShowHostModal(false)}
                style={styles.modalCancelBtn}
                accessibilityRole="button"
              >
                <Text style={styles.modalCancelText}>Batal</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => {
                  if (customHostInput.trim()) {
                    setActiveHost(customHostInput.trim());
                    setCurrentHost(getActiveHost());
                    setError('');
                  }
                  setShowHostModal(false);
                }}
                style={styles.modalSaveBtn}
                accessibilityRole="button"
              >
                <Text style={styles.modalSaveText}>Simpan</Text>
              </TouchableOpacity>
            </View>
          </View>
        </AppModal>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: Colors.surfaceCard,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 22,
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 28,
  },
  logoImage: {
    width: 34,
    height: 34,
  },
  brandWordmark: {
    fontSize: 20,
    fontFamily: Fonts.bold,
    color: Colors.text,
    letterSpacing: -0.3,
  },
  headingBlock: {
    marginBottom: 20,
    gap: 4,
  },
  heading: {
    fontSize: 26,
    fontFamily: Fonts.bold,
    color: Colors.text,
    letterSpacing: -0.4,
  },
  subheading: {
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    lineHeight: 20,
  },
  tabSwitcher: {
    marginBottom: 20,
  },
  formStack: {
    gap: 14,
  },
  fieldGroup: {
    gap: 6,
  },
  label: {
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  inputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    backgroundColor: Colors.surface,
    paddingHorizontal: 14,
    height: 50,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  inputBoxFocused: {
    backgroundColor: Colors.surfaceCard,
    borderColor: Colors.primary,
  },
  metricInputBox: {
    paddingHorizontal: 11,
  },
  input: {
    flex: 1,
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.text,
  },
  unitText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textMuted,
    marginLeft: 4,
  },
  eyeButton: {
    width: 44,
    height: 44,
    marginRight: -10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionalSection: {
    marginTop: 4,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    gap: 10,
  },
  optionalTitle: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textMuted,
  },
  metricsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  metricCol: {
    flex: 1,
    gap: 6,
  },
  submitBtn: {
    marginTop: 6,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.errorContainer,
    borderWidth: 1,
    borderColor: Colors.errorBorder,
    borderRadius: 10,
    padding: 12,
    marginBottom: 14,
    gap: 8,
  },
  errorText: {
    color: Colors.error,
    fontSize: 13,
    fontFamily: Fonts.medium,
    flex: 1,
  },
  successBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.primaryLight,
    borderRadius: 10,
    padding: 12,
    marginBottom: 14,
    gap: 8,
  },
  successText: {
    color: Colors.primary,
    fontSize: 13,
    fontFamily: Fonts.medium,
    flex: 1,
  },
  devHostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    gap: 6,
    marginTop: 28,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  devHostText: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
  },
  modalCard: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 16,
    padding: 20,
  },
  modalTitle: {
    fontSize: 17,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
    marginBottom: 4,
  },
  modalSubtitle: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    marginBottom: 14,
    lineHeight: 19,
  },
  modalInput: {
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    borderRadius: 10,
    paddingHorizontal: 14,
    height: 48,
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.text,
    marginBottom: 14,
  },
  hostChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 18,
  },
  hostChip: {
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
  },
  hostChipActive: {
    backgroundColor: Colors.primary,
    borderColor: Colors.primary,
  },
  hostChipText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.text,
  },
  hostChipTextActive: {
    color: '#FFFFFF',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  modalCancelBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  modalCancelText: {
    fontSize: 14,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  modalSaveBtn: {
    backgroundColor: Colors.primary,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 20,
    borderRadius: 10,
  },
  modalSaveText: {
    fontSize: 14,
    fontFamily: Fonts.semiBold,
    color: '#FFFFFF',
  },
});

import { useState, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Colors, { Fonts } from '@/constants/Colors';
import { PrimaryButton } from '@/components/PrimaryButton';
import { KeyboardAwareScrollView } from '@/components/KeyboardAwareScrollView';
import { AnimatedSegmentedTabs } from '@/components/AnimatedSegmentedTabs';
import { showDialog } from '@/components/AppDialog';
import { apiGetProfile, apiUpdateProfile, apiDashboardSummary, apiLogout, registerCacheReset } from '@/lib/api';

const GENDER_TABS = [
  { key: 'male', label: 'Laki-laki' },
  { key: 'female', label: 'Perempuan' },
] as const;
import {
  type ProfileForm,
  EMPTY_FORM,
  ACTIVITY_OPTIONS,
  GOAL_OPTIONS,
  profileResponseToForm,
  validateProfileForm,
  computeBmi,
  computeEstimatedCalories,
} from '@/components/profile/profileUtils';
import { AvatarCard, BmiCard, CalorieTargetCard } from '@/components/profile/ProfileSummaryCards';

let cachedProfileForm: ProfileForm | null = null;
let cachedProfileCalories = 0;
registerCacheReset(() => {
  cachedProfileForm = null;
  cachedProfileCalories = 0;
});

export default function ProfileScreen() {
  const insets = useSafeAreaInsets();
  const [loading, setLoading] = useState(!cachedProfileForm);
  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [profileLoaded, setProfileLoaded] = useState(!!cachedProfileForm);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [todayCalories, setTodayCalories] = useState(cachedProfileCalories);
  const [form, setForm] = useState<ProfileForm>(cachedProfileForm || EMPTY_FORM);

  const isDirtyRef = useRef(false);
  const reqIdRef = useRef(0);

  const fetchProfile = useCallback(async (forceReload = false) => {
    const reqId = ++reqIdRef.current;
    if (forceReload && !cachedProfileForm) {
      setLoading(true);
    }
    try {
      const [profRes, sumRes] = await Promise.all([
        apiGetProfile(),
        apiDashboardSummary(),
      ]);

      if (reqId !== reqIdRef.current) return;

      if (profRes.ok && profRes.data) {
        const loadedForm = profileResponseToForm(profRes.data);
        cachedProfileForm = loadedForm;
        setProfileLoaded(true);
        setLoadError(null);
        if (!isDirtyRef.current || forceReload) {
          setForm(loadedForm);
          if (forceReload) isDirtyRef.current = false;
        }
      } else {
        setLoadError(profRes.data?.error || 'Gagal memuat data profil. Periksa koneksi Anda.');
        if (!cachedProfileForm) setProfileLoaded(false);
      }

      if (sumRes.ok && sumRes.data) {
        const cal = Number(sumRes.data.total_calories) || 0;
        setTodayCalories(cal);
        cachedProfileCalories = cal;
      }
    } catch {
      if (reqId !== reqIdRef.current) return;
      setLoadError('Tidak dapat terhubung ke server. Periksa koneksi internet Anda.');
      if (!cachedProfileForm) setProfileLoaded(false);
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      fetchProfile(false);
      return () => {
        reqIdRef.current += 1;
      };
    }, [fetchProfile])
  );

  const updateField = (field: keyof ProfileForm, value: string) => {
    isDirtyRef.current = true;
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const handleSave = async () => {
    if (!profileLoaded || saving) return;

    const validation = validateProfileForm(form);
    if ('error' in validation) {
      showDialog({ title: 'Validasi', message: validation.error, tone: 'warning' });
      return;
    }

    setSaving(true);
    try {
      const { ok, data } = await apiUpdateProfile(validation.payload);

      if (ok) {
        const syncedForm =
          data?.data && typeof data.data === 'object'
            ? profileResponseToForm(data.data, form)
            : profileResponseToForm(validation.payload, form);
        setForm(syncedForm);
        cachedProfileForm = syncedForm;
        isDirtyRef.current = false;
        showDialog({ title: 'Tersimpan', message: 'Profil berhasil diperbarui.', tone: 'success' });
      } else {
        showDialog({ title: 'Error', message: data?.error || data?.detail || 'Gagal menyimpan profil.', tone: 'danger' });
      }
    } catch {
      showDialog({ title: 'Koneksi Error', message: 'Terjadi kesalahan jaringan.', tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = () => {
    if (loggingOut) return;
    showDialog({
      title: 'Konfirmasi Keluar',
      message: 'Apakah Anda yakin ingin keluar dari akun?',
      tone: 'danger',
      icon: 'log-out',
      buttons: [
        { text: 'Batal', style: 'cancel' },
        {
          text: 'Keluar',
          style: 'destructive',
          onPress: async () => {
            if (loggingOut) return;
            setLoggingOut(true);
            try {
              await apiLogout();
            } catch {
              showDialog({
                title: 'Error',
                message: 'Gagal keluar dari akun. Silakan coba lagi.',
                tone: 'danger',
              });
              setLoggingOut(false);
            }
          },
        },
      ],
    });
  };

  const bmi = computeBmi(form.weight, form.height);
  const estimatedCal = computeEstimatedCalories(form);

  if (loading) {
    return (
      <View style={styles.centerContainer}>
        <ActivityIndicator size="large" color={Colors.primary} />
      </View>
    );
  }

  return (
    <KeyboardAwareScrollView
      containerStyle={styles.container}
      style={styles.container}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      extraScrollHeight={36}
    >
        <AvatarCard
          fullName={form.fullName}
          username={form.username}
          email={form.email}
          topInset={Math.max(insets.top, 24)}
        />

        {loadError && (
          <View style={styles.errorBanner} accessibilityRole="alert">
            <Text style={styles.errorBannerText}>{loadError}</Text>
            <TouchableOpacity
              style={styles.retryBtn}
              onPress={() => fetchProfile(true)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Coba muat ulang profil"
            >
              <Text style={styles.retryBtnText}>Coba Lagi</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Section 1: Informasi Pribadi (Figma About Me stacked white inputs) */}
        <View style={styles.sectionBlock}>
          <Text style={styles.sectionTitle}>Informasi Pribadi</Text>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Nama Lengkap</Text>
            <View style={styles.iconInputBox}>
              <Feather name="user" size={17} color={Colors.textMuted} />
              <TextInput
                style={styles.inputInner}
                accessibilityLabel="Nama Lengkap"
                maxLength={120}
                value={form.fullName}
                onChangeText={(val) => updateField('fullName', val)}
              />
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Email</Text>
            <View style={[styles.iconInputBox, styles.inputDisabledBox]}>
              <Feather name="mail" size={17} color={Colors.textMuted} />
              <TextInput
                style={[styles.inputInner, styles.inputDisabledText]}
                accessibilityLabel="Email"
                value={form.email}
                editable={false}
              />
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Username</Text>
            <View style={[styles.iconInputBox, styles.inputDisabledBox]}>
              <Feather name="at-sign" size={17} color={Colors.textMuted} />
              <TextInput
                style={[styles.inputInner, styles.inputDisabledText]}
                accessibilityLabel="Username"
                value={form.username}
                editable={false}
              />
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Usia</Text>
            <View style={styles.iconInputBox}>
              <Feather name="calendar" size={17} color={Colors.textMuted} />
              <TextInput
                style={styles.inputInner}
                accessibilityLabel="Usia dalam tahun"
                keyboardType="number-pad"
                value={form.age}
                onChangeText={(val) => updateField('age', val)}
              />
              <Text style={styles.unitText}>tahun</Text>
            </View>
          </View>
        </View>

        {/* Section 2: Metrik Tubuh */}
        <View style={styles.card}>
          <View style={styles.cardTitleRow}>
            <View style={styles.cardIconCircle}>
              <Feather name="activity" size={16} color={Colors.primary} />
            </View>
            <Text style={styles.cardTitle}>Metrik Tubuh</Text>
          </View>

          <View style={styles.row}>
            <View style={[styles.field, { flex: 1 }]}>
              <Text style={styles.fieldLabel}>Berat Badan</Text>
              <View style={styles.inputWithUnit}>
                <TextInput
                  style={styles.inputInner}
                  accessibilityLabel="Berat badan dalam kilogram"
                  keyboardType="decimal-pad"
                  value={form.weight}
                  onChangeText={(val) => updateField('weight', val)}
                />
                <Text style={styles.unitText}>kg</Text>
              </View>
            </View>

            <View style={[styles.field, { flex: 1 }]}>
              <Text style={styles.fieldLabel}>Tinggi Badan</Text>
              <View style={styles.inputWithUnit}>
                <TextInput
                  style={styles.inputInner}
                  accessibilityLabel="Tinggi badan dalam sentimeter"
                  keyboardType="decimal-pad"
                  value={form.height}
                  onChangeText={(val) => updateField('height', val)}
                />
                <Text style={styles.unitText}>cm</Text>
              </View>
            </View>
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Jenis Kelamin</Text>
            <AnimatedSegmentedTabs
              items={GENDER_TABS}
              activeKey={form.gender === 'female' ? 'female' : 'male'}
              onChange={(val) => updateField('gender', val)}
            />
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Tingkat Aktivitas</Text>
            <View style={styles.activityList} accessibilityRole="radiogroup">
              {ACTIVITY_OPTIONS.map((opt) => {
                const active = form.activityLevel === opt.key;
                return (
                  <TouchableOpacity
                    key={opt.key}
                    style={[styles.activityOption, active && styles.activityOptionActive]}
                    onPress={() => updateField('activityLevel', opt.key)}
                    activeOpacity={0.8}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                  >
                    <View style={[styles.radioDot, active && styles.radioDotActive]} />
                    <Text style={[styles.activityText, active && styles.activityTextActive]}>{opt.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </View>

        <BmiCard bmi={bmi} />

        {/* Section 3: Target Kesehatan */}
        <View style={styles.card}>
          <View style={styles.cardTitleRow}>
            <View style={styles.cardIconCircle}>
              <Feather name="target" size={16} color={Colors.primary} />
            </View>
            <Text style={styles.cardTitle}>Target Kesehatan</Text>
          </View>

          <View style={styles.goalRow} accessibilityRole="radiogroup">
            {GOAL_OPTIONS.map((g) => {
              const active = form.goal === g.key;
              return (
                <TouchableOpacity
                  key={g.key}
                  style={[styles.goalCard, active && styles.goalCardActive]}
                  onPress={() => updateField('goal', g.key)}
                  activeOpacity={0.8}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                >
                  <View style={[styles.goalIconCircle, active && styles.goalIconCircleActive]}>
                    <Feather name={g.icon} size={18} color={active ? Colors.primary : Colors.textMuted} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.goalLabel, active && styles.goalLabelActive]}>{g.label}</Text>
                    <Text style={styles.goalDesc}>{g.desc}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <CalorieTargetCard todayCalories={todayCalories} estimatedCal={estimatedCal} />

        {/* Actions */}
        <View style={styles.actionButtons}>
          <PrimaryButton
            label="Simpan Perubahan"
            icon="check"
            onPress={handleSave}
            loading={saving}
            disabled={!profileLoaded}
          />

          <TouchableOpacity
            style={[styles.logoutBtn, loggingOut && styles.btnDisabled]}
            onPress={handleLogout}
            disabled={loggingOut}
            activeOpacity={0.85}
            accessibilityRole="button"
          >
            {loggingOut ? (
              <ActivityIndicator color={Colors.error} />
            ) : (
              <>
                <Feather name="log-out" size={17} color={Colors.error} />
                <Text style={styles.logoutBtnText}>Keluar dari Akun</Text>
              </>
            )}
          </TouchableOpacity>
        </View>
      </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.surface,
  },
  content: {
    paddingHorizontal: 16,
    paddingBottom: 44,
    gap: 16,
  },
  centerContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surface,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    backgroundColor: Colors.errorContainer,
    borderWidth: 1,
    borderColor: Colors.errorBorder,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  errorBannerText: {
    flex: 1,
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.error,
  },
  retryBtn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Colors.error,
    backgroundColor: Colors.surfaceCard,
  },
  retryBtnText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.error,
  },
  sectionBlock: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 16,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  iconInputBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 10,
    paddingHorizontal: 14,
    height: 52,
    gap: 10,
  },
  inputDisabledBox: {
    backgroundColor: Colors.surfaceContainer,
  },
  inputDisabledText: {
    color: Colors.textMuted,
  },
  card: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 12,
    padding: 18,
    gap: 14,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.03,
    shadowRadius: 4,
    elevation: 1,
  },
  cardTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  cardIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: Colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardTitle: {
    fontSize: 15,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  field: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  inputWithUnit: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 10,
    backgroundColor: Colors.surface,
    paddingHorizontal: 12,
    height: 48,
  },
  inputInner: {
    flex: 1,
    fontSize: 14,
    fontFamily: Fonts.regular,
    color: Colors.text,
  },
  unitText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textMuted,
  },
  row: {
    flexDirection: 'row',
    gap: 12,
  },
  activityList: {
    gap: 8,
  },
  activityOption: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 46,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    gap: 10,
  },
  activityOptionActive: {
    borderColor: Colors.primaryUi,
    backgroundColor: Colors.primaryLight,
  },
  radioDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: Colors.textMuted,
  },
  radioDotActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primary,
  },
  activityText: {
    flex: 1,
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
  },
  activityTextActive: {
    color: Colors.primary,
    fontFamily: Fonts.semiBold,
  },
  goalRow: {
    gap: 10,
  },
  goalCard: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 54,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    gap: 12,
  },
  goalCardActive: {
    borderColor: Colors.primaryUi,
    backgroundColor: Colors.primaryLight,
  },
  goalIconCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: Colors.surfaceCard,
    alignItems: 'center',
    justifyContent: 'center',
  },
  goalIconCircleActive: {
    borderWidth: 1,
    borderColor: Colors.primarySoft,
  },
  goalLabel: {
    fontSize: 14,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  goalLabelActive: {
    color: Colors.primary,
  },
  goalDesc: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
  },
  actionButtons: {
    gap: 12,
    marginTop: 4,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  logoutBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1.5,
    borderColor: Colors.error,
    borderRadius: 10,
    height: 48,
  },
  logoutBtnText: {
    color: Colors.error,
    fontSize: 14,
    fontFamily: Fonts.semiBold,
  },
});

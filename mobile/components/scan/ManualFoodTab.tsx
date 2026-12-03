import { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
  AppState,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import Colors, { Fonts } from '@/constants/Colors';
import { PrimaryButton } from '@/components/PrimaryButton';
import { showDialog } from '@/components/AppDialog';
import {
  type CatalogFoodItem,
  type FoodValidationRequest,
  apiSearchFoodCatalog,
  apiListFoodRequests,
  apiCreateFoodRequest,
  apiDeleteFoodRequest,
} from '@/lib/api';

const POPULAR_FOOD_QUERIES = [
  'Nasi Putih',
  'Nasi Goreng',
  'Ayam Bakar',
  'Telur',
  'Tempe Mendoan',
  'Soto',
  'Bakso',
  'Rendang',
];

export function cleanDisplayFoodName(raw: string): string {
  return raw.replace(/,\s*(masakan|segar|mentah)\s*$/i, '').trim();
}

interface ManualFoodTabProps {
  query: string;
  onChangeQuery: (next: string) => void;
  onSelectFood: (item: CatalogFoodItem) => void;
}

export function ManualFoodTab({
  query,
  onChangeQuery,
  onSelectFood,
}: ManualFoodTabProps) {
  const [results, setResults] = useState<CatalogFoodItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  const [requests, setRequests] = useState<FoodValidationRequest[]>([]);
  const [showMyRequests, setShowMyRequests] = useState(false);
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [reqName, setReqName] = useState('');
  const [reqNotes, setReqNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const trimmedQuery = query.trim();
  const hasActiveSearch = trimmedQuery.length >= 2;
  const hasPendingRequests = requests.some((r) => r.status === 'pending');

  const loadMyRequests = useCallback(async () => {
    try {
      const { ok, data } = await apiListFoodRequests();
      if (ok && Array.isArray(data?.items)) {
        setRequests(data.items);
      }
    } catch {}
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadMyRequests();
    }, [loadMyRequests])
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void loadMyRequests();
    });
    return () => sub.remove();
  }, [loadMyRequests]);

  useEffect(() => {
    if (!hasPendingRequests && !showMyRequests) return;
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void loadMyRequests();
    }, 12000);
    return () => clearInterval(timer);
  }, [hasPendingRequests, showMyRequests, loadMyRequests]);

  useEffect(() => {
    if (!hasActiveSearch) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      setSearchError('');
      try {
        const { ok, data } = await apiSearchFoodCatalog(trimmedQuery, 15);
        if (cancelled) return;
        if (ok && Array.isArray(data?.results)) {
          setResults(data.results);
        } else {
          setSearchError(data?.error || 'Gagal mencari katalog makanan.');
        }
      } catch {
        if (!cancelled) setSearchError('Tidak dapat terhubung ke server.');
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedQuery, hasActiveSearch]);

  const openRequestForm = () => {
    setReqName(trimmedQuery || reqName);
    setShowRequestForm(true);
  };

  const handleSubmitRequest = async () => {
    if (!reqName.trim() || submitting) {
      showDialog({
        title: 'Validasi',
        message: 'Masukkan nama makanan yang ingin diajukan.',
        tone: 'warning',
      });
      return;
    }
    setSubmitting(true);
    try {
      const { ok, data } = await apiCreateFoodRequest({
        food_name: reqName.trim(),
        request_notes: reqNotes.trim(),
      });
      if (ok) {
        showDialog({
          title: 'Pengajuan Terkirim',
          message: `"${reqName.trim()}" sudah diteruskan ke Ahli Gizi untuk divalidasi kandungan kalorinya.`,
          tone: 'success',
        });
        setReqName('');
        setReqNotes('');
        setShowRequestForm(false);
        setShowMyRequests(true);
        await loadMyRequests();
      } else {
        showDialog({
          title: 'Gagal',
          message: data?.error || 'Gagal mengirim pengajuan makanan.',
          tone: 'danger',
        });
      }
    } catch {
      showDialog({
        title: 'Koneksi Error',
        message: 'Tidak dapat terhubung ke server.',
        tone: 'danger',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteRequest = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      const { ok, data } = await apiDeleteFoodRequest(id);
      if (!ok) {
        showDialog({
          title: 'Gagal Menghapus',
          message: data?.error || 'Pengajuan tidak dapat dihapus.',
          tone: 'danger',
        });
      }
      await loadMyRequests();
    } catch {
      showDialog({
        title: 'Koneksi Error',
        message: 'Tidak dapat terhubung ke server.',
        tone: 'danger',
      });
    } finally {
      setDeletingId(null);
    }
  };

  // Dedicated request form view so search & submission never crowd each other
  if (showRequestForm) {
    return (
      <View style={styles.card}>
        <TouchableOpacity
          style={styles.backBtn}
          onPress={() => setShowRequestForm(false)}
          accessibilityRole="button"
          activeOpacity={0.8}
        >
          <Feather name="arrow-left" size={16} color={Colors.text} />
          <Text style={styles.backBtnText}>Kembali ke Pencarian</Text>
        </TouchableOpacity>

        <Text style={styles.sectionTitle}>Ajukan ke Ahli Gizi</Text>
        <Text style={styles.sectionSub}>
          Ahli Gizi akan menghitung dan memvalidasi kandungan kalori makanan ini agar muncul di katalog pencarian.
        </Text>

        <View style={styles.requestForm}>
          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Nama Makanan *</Text>
            <TextInput
              style={styles.formInput}
              placeholder="Contoh: Seblak Kuah Ceker"
              placeholderTextColor={Colors.textMuted}
              accessibilityLabel="Nama makanan yang diajukan"
              maxLength={120}
              value={reqName}
              onChangeText={setReqName}
            />
          </View>

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Takaran / Komposisi Singkat (Opsional)</Text>
            <TextInput
              style={styles.formInput}
              placeholder="Contoh: 1 mangkuk sedang dengan telur dan kerupuk"
              placeholderTextColor={Colors.textMuted}
              accessibilityLabel="Catatan komposisi atau porsi"
              maxLength={300}
              value={reqNotes}
              onChangeText={setReqNotes}
            />
          </View>

          <PrimaryButton
            label="Kirim ke Ahli Gizi"
            icon="send"
            loading={submitting}
            onPress={handleSubmitRequest}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Text style={styles.sectionTitle}>Cari Makanan</Text>
        {requests.length > 0 && (
          <TouchableOpacity
            style={styles.backBtn}
            onPress={() => {
              const next = !showMyRequests;
              setShowMyRequests(next);
              if (next) void loadMyRequests();
            }}
            accessibilityRole="button"
            activeOpacity={0.8}
          >
            <Text style={styles.backBtnText}>
              {showMyRequests ? 'Tutup Pengajuan' : `Pengajuan Saya (${requests.length})`}
            </Text>
          </TouchableOpacity>
        )}
      </View>

      <View style={styles.searchBox}>
        <Feather name="search" size={17} color={Colors.textMuted} />
        <TextInput
          style={styles.searchInput}
          placeholder="Ketik makanan yang Anda makan (mis. Nasi Goreng, Soto)..."
          placeholderTextColor={Colors.textMuted}
          accessibilityLabel="Cari nama makanan manual"
          value={query}
          onChangeText={onChangeQuery}
        />
        {query ? (
          <TouchableOpacity
            style={styles.clearBtn}
            onPress={() => onChangeQuery('')}
            accessibilityRole="button"
            accessibilityLabel="Hapus kata kunci pencarian"
          >
            <Feather name="x" size={16} color={Colors.textMuted} />
          </TouchableOpacity>
        ) : null}
      </View>

      {showMyRequests && requests.length > 0 && (
        <View style={styles.myReqList}>
          <Text style={styles.myReqTitle}>Status Pengajuan Makanan Saya</Text>
          {requests.map((r) => {
            const grams = Math.max(10, Math.round(r.serving_grams || 100));
            const cals = Math.round(((Number(r.calories_100g) || 0) * grams) / 100);
            return (
              <View key={r.id} style={styles.myReqRow}>
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={styles.foodItemName}>{r.food_name}</Text>
                  <View
                    style={[
                      styles.sourcePill,
                      r.status === 'approved'
                        ? styles.sourcePillAg
                        : r.status === 'pending'
                        ? styles.sourcePillPending
                        : styles.sourcePillRejected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.sourcePillText,
                        r.status === 'approved'
                          ? styles.sourcePillTextAg
                          : r.status === 'pending'
                          ? styles.sourcePillTextPending
                          : styles.sourcePillTextRejected,
                      ]}
                    >
                      {r.status === 'approved'
                        ? `Tervalidasi (${cals} kkal / ${grams}g)`
                        : r.status === 'pending'
                        ? 'Menunggu Validasi Ahli Gizi'
                        : `Ditolak: ${r.rejection_reason || 'Tidak sesuai'}`}
                    </Text>
                  </View>
                </View>

                {r.status === 'approved' ? (
                  <TouchableOpacity
                    style={styles.pickApprovedBtn}
                    onPress={() => onSelectFood(r)}
                    accessibilityRole="button"
                    activeOpacity={0.8}
                  >
                    <Text style={styles.pickApprovedText}>Pilih</Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={styles.deleteReqBtn}
                    onPress={() => handleDeleteRequest(r.id)}
                    disabled={deletingId === r.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Hapus pengajuan ${r.food_name}`}
                  >
                    {deletingId === r.id ? (
                      <ActivityIndicator size="small" color={Colors.error} />
                    ) : (
                      <Feather name="trash-2" size={16} color={Colors.error} />
                    )}
                  </TouchableOpacity>
                )}
              </View>
            );
          })}
        </View>
      )}

      {searchError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{searchError}</Text>
        </View>
      ) : null}

      {!hasActiveSearch ? (
        <View style={styles.quickSection}>
          <Text style={styles.quickHint}>
            Ketik minimal 2 huruf, atau pilih cepat hidangan populer:
          </Text>
          <View style={styles.quickChipsWrap}>
            {POPULAR_FOOD_QUERIES.map((chip) => (
              <TouchableOpacity
                key={chip}
                style={styles.quickChip}
                onPress={() => onChangeQuery(chip)}
                accessibilityRole="button"
                activeOpacity={0.8}
              >
                <Text style={styles.quickChipText}>{chip}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      ) : searching ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="small" color={Colors.primary} />
          <Text style={styles.mutedNote}>Mencari &ldquo;{trimmedQuery}&rdquo; di katalog gizi...</Text>
        </View>
      ) : results.length === 0 ? (
        <View style={styles.centerBox}>
          <Text style={styles.mutedNote}>
            &ldquo;{trimmedQuery}&rdquo; belum ada di katalog gizi saat ini.
          </Text>
          <TouchableOpacity
            style={styles.outlineActionBtn}
            onPress={openRequestForm}
            accessibilityRole="button"
            activeOpacity={0.8}
          >
            <Feather name="plus-circle" size={15} color={Colors.primary} />
            <Text style={styles.outlineActionText}>Ajukan ke Ahli Gizi</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          <View style={styles.listStack}>
            {results.map((item) => {
              const isNutritionist = item.source === 'nutritionist';
              const grams = Math.max(10, Math.round(item.serving_grams || 100));
              const scale = grams / 100;
              const servingCal = Math.round((Number(item.calories_100g) || 0) * scale);
              const prot = Math.round((Number(item.protein_100g) || 0) * scale * 10) / 10;
              const carbs = Math.round((Number(item.carbs_100g) || 0) * scale * 10) / 10;
              const fat = Math.round((Number(item.fat_100g) || 0) * scale * 10) / 10;

              return (
                <TouchableOpacity
                  key={item.id}
                  style={styles.foodItem}
                  onPress={() => onSelectFood(item)}
                  accessibilityRole="button"
                  activeOpacity={0.8}
                >
                  <View style={styles.foodItemTop}>
                    <Text style={styles.foodItemName} numberOfLines={2}>
                      {cleanDisplayFoodName(item.food_name)}
                    </Text>
                    <Text style={styles.foodItemCal}>
                      {servingCal} kkal · {grams}g
                    </Text>
                  </View>

                  <View style={styles.foodItemBottom}>
                    {isNutritionist ? (
                      <View style={[styles.sourcePill, styles.sourcePillAg]}>
                        <Text style={[styles.sourcePillText, styles.sourcePillTextAg]}>
                          Tervalidasi Ahli Gizi
                        </Text>
                      </View>
                    ) : (
                      <Text style={styles.datasetSourceText}>Data Gizi Indonesia</Text>
                    )}

                    <Text style={styles.macroSummary}>
                      P {prot}g · K {carbs}g · L {fat}g
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          <View style={styles.requestSection}>
            <View style={styles.requestHeader}>
              <Text style={styles.requestPrompt}>Hidangan spesifik belum cocok?</Text>
              <TouchableOpacity
                style={styles.outlineActionBtn}
                onPress={openRequestForm}
                accessibilityRole="button"
                activeOpacity={0.8}
              >
                <Text style={styles.outlineActionText}>Ajukan Makanan Baru</Text>
              </TouchableOpacity>
            </View>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 14,
    padding: 16,
    gap: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 6,
    elevation: 1,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  sectionTitle: {
    fontSize: 16,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  sectionSub: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    marginTop: -4,
    lineHeight: 18,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  backBtnText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: Colors.surface,
    borderRadius: 10,
    paddingLeft: 12,
    paddingRight: 4,
    height: 48,
    borderWidth: 1,
    borderColor: Colors.border,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.text,
  },
  clearBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickSection: {
    gap: 10,
    paddingVertical: 4,
  },
  quickHint: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
  },
  quickChipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  quickChip: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    justifyContent: 'center',
    alignItems: 'center',
  },
  quickChipText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.text,
  },
  errorBox: {
    backgroundColor: Colors.errorContainer,
    borderWidth: 1,
    borderColor: Colors.errorBorder,
    borderRadius: 10,
    padding: 10,
  },
  errorText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.error,
  },
  centerBox: {
    paddingVertical: 20,
    paddingHorizontal: 14,
    alignItems: 'center',
    gap: 10,
    backgroundColor: Colors.surface,
    borderRadius: 10,
  },
  mutedNote: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
    textAlign: 'center',
    lineHeight: 18,
  },
  listStack: {
    gap: 8,
  },
  foodItem: {
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    gap: 6,
  },
  foodItemTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
  },
  foodItemName: {
    flex: 1,
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  foodItemCal: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  foodItemBottom: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  datasetSourceText: {
    fontSize: 11,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
  },
  sourcePill: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  sourcePillAg: {
    backgroundColor: Colors.primaryLight,
  },
  sourcePillPending: {
    backgroundColor: Colors.warningContainer,
  },
  sourcePillRejected: {
    backgroundColor: Colors.errorContainer,
  },
  sourcePillText: {
    fontSize: 10,
    fontFamily: Fonts.semiBold,
  },
  sourcePillTextAg: {
    color: Colors.primary,
  },
  sourcePillTextPending: {
    color: Colors.warning,
  },
  sourcePillTextRejected: {
    color: Colors.error,
  },
  macroSummary: {
    fontSize: 11,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
  },
  requestSection: {
    borderTopWidth: 1,
    borderTopColor: Colors.border,
    paddingTop: 12,
  },
  requestHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  requestPrompt: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
  },
  outlineActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: Colors.primary,
    backgroundColor: Colors.surfaceCard,
  },
  outlineActionText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  requestForm: {
    gap: 10,
  },
  field: {
    gap: 4,
  },
  fieldLabel: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  formInput: {
    height: 46,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    paddingHorizontal: 12,
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.text,
  },
  myReqList: {
    gap: 8,
    padding: 12,
    borderRadius: 10,
    backgroundColor: Colors.surface,
  },
  myReqTitle: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  myReqRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surfaceCard,
  },
  pickApprovedBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: Colors.primaryLight,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pickApprovedText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  deleteReqBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

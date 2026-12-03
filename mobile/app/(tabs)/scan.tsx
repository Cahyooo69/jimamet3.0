import { useState, useRef, useCallback, useEffect, type ComponentRef } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  Image,
  ActivityIndicator,
  ScrollView,
  Linking,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Colors, { Fonts } from '@/constants/Colors';
import { PrimaryButton } from '@/components/PrimaryButton';
import { KeyboardAwareScrollView } from '@/components/KeyboardAwareScrollView';
import { AnimatedSegmentedTabs, AnimatedSwitchPanel } from '@/components/AnimatedSegmentedTabs';
import { showDialog } from '@/components/AppDialog';
import { ManualFoodTab, cleanDisplayFoodName } from '@/components/scan/ManualFoodTab';
import {
  type CatalogFoodItem,
  apiDetectFood,
  apiDetectFrame,
  apiCreateFoodRecord,
  getWsDetectUrl,
} from '@/lib/api';
import { formatFoodLabel } from '@/lib/food-labels';
import { round1 } from '@/components/profile/profileUtils';

const SCAN_TABS = [
  { key: 'realtime', label: 'Kamera', icon: 'camera' },
  { key: 'manual', label: 'Cari Manual', icon: 'search' },
] as const;

const LIVE_BOX_COLORS = ['#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#00BCD4', '#E91E63'];

interface RawDetection {
  class_id?: number;
  food_name?: string;
  raw_label?: string;
  confidence?: number;
  bbox_normalized?: [number, number, number, number];
  nutrition?: {
    calories?: number;
    protein?: number;
    carbs?: number;
    fat?: number;
    fiber?: number;
    sugar?: number;
    serving_size?: number;
    serving_unit?: string;
    source?: string;
  };
}

interface DetectionItem {
  food_name: string;
  basePortionGrams: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  sugar: number;
  per100g?: {
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    fiber: number;
    sugar: number;
  };
  confidence: number;
  validatedBadge?: string;
  nutritionUnavailable: boolean;
  tags: string[];
  recommendation: string;
}

const MIN_PORTION_GRAMS = 10;
const MAX_PORTION_GRAMS = 2000;
const PORTION_PRESETS = [50, 100, 150, 250];

function normalizeDetection(raw: RawDetection): DetectionItem {
  const nutrition = raw.nutrition || {};
  const foodName =
    nutrition.source === 'nutritionist' && raw.food_name
      ? raw.food_name
      : formatFoodLabel(raw.food_name || raw.raw_label || 'Makanan Terdeteksi');

  const rawGrams = Number(nutrition.serving_size ?? 100);
  const rawUnit = String(nutrition.serving_unit || 'g').trim().toLowerCase();
  const isGramUnit = rawUnit === 'g' || rawUnit === 'gr' || rawUnit === 'gram' || rawUnit === 'grams';
  // Non-gram units (e.g., "1 pcs", "2 slice") must not clamp to 10g or 100g selection would 10x calories
  const basePortionGrams =
    isGramUnit && Number.isFinite(rawGrams) && rawGrams > 0
      ? Math.min(MAX_PORTION_GRAMS, Math.max(MIN_PORTION_GRAMS, Math.round(rawGrams)))
      : 100;

  const isUnavailable =
    nutrition.source === 'unavailable' ||
    nutrition.source === 'unmatched' ||
    nutrition.calories == null;

  const safeNum = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  const cal = isUnavailable ? 0 : Math.round(safeNum(nutrition.calories));
  const prot = isUnavailable ? 0 : round1(safeNum(nutrition.protein));
  const carb = isUnavailable ? 0 : round1(safeNum(nutrition.carbs));
  const fatVal = isUnavailable ? 0 : round1(safeNum(nutrition.fat));
  const fib = isUnavailable ? 0 : round1(safeNum(nutrition.fiber));
  const sug = isUnavailable ? 0 : round1(safeNum(nutrition.sugar));

  const confVal = typeof raw.confidence === 'number' ? Math.round(raw.confidence) : 0;

  const tags: string[] = [];
  if (isUnavailable) {
    tags.push('Data Tidak Tersedia');
  } else {
    if (nutrition.source === 'nutritionist') tags.push('Tervalidasi Ahli Gizi');
    else if (nutrition.source === 'csv') tags.push('Dataset Gizi');
    else tags.push('Estimasi AI');
    if (prot > 10) tags.push('Tinggi Protein');
    if (fatVal < 5) tags.push('Rendah Lemak');
    if (fib > 3) tags.push('Kaya Serat');
  }

  const recommendation = isUnavailable
    ? 'Data gizi untuk hidangan ini belum tersedia. Coba ambil foto ulang dengan pencahayaan lebih jelas.'
    : `Porsi standar ${basePortionGrams}g terdeteksi sekitar ${cal} kkal. Sesuaikan gram porsi di bawah bila berbeda.`;

  return {
    food_name: foodName,
    basePortionGrams,
    calories: cal,
    protein: prot,
    carbs: carb,
    fat: fatVal,
    fiber: fib,
    sugar: sug,
    confidence: confVal,
    validatedBadge: nutrition.source === 'nutritionist' ? 'Tervalidasi Ahli Gizi' : undefined,
    nutritionUnavailable: isUnavailable,
    tags,
    recommendation,
  };
}

function catalogItemToDetection(item: CatalogFoodItem): DetectionItem {
  const baseGrams = Math.min(MAX_PORTION_GRAMS, Math.max(MIN_PORTION_GRAMS, Math.round(item.serving_grams || 100)));
  const per100g = {
    calories: Number(item.calories_100g) || 0,
    protein: Number(item.protein_100g) || 0,
    carbs: Number(item.carbs_100g) || 0,
    fat: Number(item.fat_100g) || 0,
    fiber: Number(item.fiber_100g) || 0,
    sugar: Number(item.sugar_100g) || 0,
  };
  const scale = baseGrams / 100;
  const cal = Math.round(per100g.calories * scale);
  const prot = round1(per100g.protein * scale);
  const carb = round1(per100g.carbs * scale);
  const fatVal = round1(per100g.fat * scale);
  const fib = round1(per100g.fiber * scale);
  const sug = round1(per100g.sugar * scale);

  const tags: string[] = [
    item.source === 'nutritionist' ? 'Tervalidasi Ahli Gizi' : 'Dataset Gizi Terkurasi',
  ];
  if (prot > 10) tags.push('Tinggi Protein');
  if (fatVal < 5) tags.push('Rendah Lemak');
  if (fib > 3) tags.push('Kaya Serat');

  return {
    food_name: cleanDisplayFoodName(item.food_name),
    basePortionGrams: baseGrams,
    calories: cal,
    protein: prot,
    carbs: carb,
    fat: fatVal,
    fiber: fib,
    sugar: sug,
    per100g,
    confidence: 100,
    validatedBadge:
      item.source === 'nutritionist' ? `Tervalidasi: ${item.validated_by}` : 'Dataset Gizi',
    nutritionUnavailable: false,
    tags,
    recommendation:
      item.source === 'nutritionist'
        ? `Kandungan kalori dan makronutrien telah divalidasi oleh ${item.validated_by}. Sesuaikan berat porsi sesuai hidangan Anda.`
        : 'Data gizi dihitung proporsional per 100 gram dari basis data gizi makanan Indonesia.',
  };
}

export default function ScanScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [isFocused, setIsFocused] = useState(false);
  const [activeTab, setActiveTab] = useState<'realtime' | 'manual'>('realtime');
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const imageBase64Ref = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  const askedPermissionRef = useRef(false);
  const capturingRef = useRef(false);
  const pickingRef = useRef(false);
  const liveCapturePromiseRef = useRef<Promise<unknown> | null>(null);
  const lastLiveFrameRef = useRef<{
    uri: string;
    base64: string;
    detections: RawDetection[];
    ts: number;
  } | null>(null);

  const [cameraReady, setCameraReady] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [facing, setFacing] = useState<'back' | 'front'>('back');

  const [liveDetections, setLiveDetections] = useState<RawDetection[]>([]);
  const [livePersonDetected, setLivePersonDetected] = useState(false);
  const [liveLatencyMs, setLiveLatencyMs] = useState(0);

  const [imageUri, setImageUri] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [detections, setDetections] = useState<DetectionItem[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [portionGrams, setPortionGrams] = useState(100);
  const [portionDraft, setPortionDraft] = useState<string | null>(null);
  const [manualQuery, setManualQuery] = useState('');

  const savedRef = useRef(false);
  const hasPendingScanRef = useRef(false);
  savedRef.current = saved;
  hasPendingScanRef.current = Boolean(imageUri) || detections.length > 0;
  capturingRef.current = capturing;

  const clearLiveState = useCallback(() => {
    lastLiveFrameRef.current = null;
    setLiveDetections([]);
    setLivePersonDetected(false);
    setLiveLatencyMs(0);
  }, []);

  const resetScan = useCallback(
    (targetTab: 'realtime' | 'manual') => {
      requestIdRef.current += 1;
      imageBase64Ref.current = null;
      clearLiveState();
      setImageUri(null);
      setDetections([]);
      setActiveIndex(0);
      setPortionGrams(100);
      setPortionDraft(null);
      setAnalyzing(false);
      setSaved(false);
      setTorchOn(false);
      setCameraReady(false);
      setActiveTab(targetTab);
    },
    [clearLiveState]
  );

  useFocusEffect(
    useCallback(() => {
      // Re-entering Scan AI after saving or with no pending scan always opens live camera
      if (savedRef.current) {
        resetScan('realtime');
      } else if (!hasPendingScanRef.current) {
        setActiveTab('realtime');
      }
      setIsFocused(true);
      return () => {
        setIsFocused(false);
        setTorchOn(false);
        setCameraReady(false);
        clearLiveState();
      };
    }, [resetScan, clearLiveState])
  );

  // Auto-request camera permission once on initial open of Kamera Langsung
  useEffect(() => {
    if (
      isFocused &&
      activeTab === 'realtime' &&
      !imageUri &&
      permission &&
      !permission.granted &&
      permission.canAskAgain &&
      !askedPermissionRef.current
    ) {
      askedPermissionRef.current = true;
      requestPermission();
    }
  }, [isFocused, activeTab, imageUri, permission, requestPermission]);

  const handleRequestCamera = () => {
    if (permission && !permission.canAskAgain) {
      Linking.openSettings();
      return;
    }
    requestPermission();
  };

  const detection = detections[activeIndex] ?? null;

  const compressImage = useCallback(async (uri: string, maxDim = 1080, compress = 0.8) => {
    // Downsample during decode so high-MP Android camera photos never OOM before resize
    const context = ImageManipulator.ImageManipulator.manipulate(uri, {
      maxWidth: maxDim,
      maxHeight: maxDim,
    });
    try {
      const rendered = await context.renderAsync();
      try {
        return await rendered.saveAsync({
          compress,
          format: ImageManipulator.SaveFormat.JPEG,
          base64: true,
        });
      } finally {
        rendered.release();
      }
    } finally {
      context.release();
    }
  }, []);

  // Real-time food detection stream while camera viewfinder is active
  useEffect(() => {
    if (!isFocused || activeTab !== 'realtime' || imageUri || !cameraReady || !permission?.granted) {
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;
    let wsFailed = false;
    let wsRetryAt = 0;
    let pendingResolve: ((res: any) => void) | null = null;
    let pendingTs: number | null = null;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;

    const settlePending = (val: any) => {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      pendingTs = null;
      if (pendingResolve) {
        const resolve = pendingResolve;
        pendingResolve = null;
        resolve(val);
      }
    };

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });

    const markWsFailed = () => {
      wsFailed = true;
      wsRetryAt = Date.now() + 8000;
      settlePending(null);
    };

    const connectWs = async () => {
      try {
        if (ws) {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          try {
            ws.close();
          } catch {}
          ws = null;
        }
        wsFailed = false;
        const wsUrl = await getWsDetectUrl();
        if (cancelled || !wsUrl) {
          markWsFailed();
          return;
        }
        const socket = new WebSocket(wsUrl);
        ws = socket;
        socket.onmessage = (event) => {
          if (ws !== socket) return;
          try {
            const parsed = JSON.parse(event.data);
            // Ignore late/out-of-order frame responses whose timestamp doesn't match the in-flight frame
            if (pendingTs !== null && parsed?.ts != null && Number(parsed.ts) !== pendingTs) {
              return;
            }
            settlePending(parsed);
          } catch {
            settlePending(null);
          }
        };
        socket.onerror = () => {
          if (ws === socket) markWsFailed();
        };
        socket.onclose = () => {
          if (ws === socket) markWsFailed();
        };
      } catch {
        markWsFailed();
      }
    };

    const sendFrameWs = (frameData: string, sendTs: number): Promise<any> =>
      new Promise((resolve) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          resolve(null);
          return;
        }
        pendingResolve = resolve;
        pendingTs = sendTs;
        pendingTimer = setTimeout(() => settlePending(null), 4500);
        try {
          ws.send(
            JSON.stringify({
              frame: frameData,
              ts: sendTs,
              conf: 0.35,
              imgsz: 384,
              fast: true,
            })
          );
        } catch {
          markWsFailed();
        }
      });

    const runLoop = async () => {
      await connectWs();
      // Give WS handshake up to 500ms on mobile 4G before first frame falls back to HTTP
      for (let i = 0; i < 10 && !cancelled && !wsFailed; i += 1) {
        if (ws && ws.readyState === WebSocket.OPEN) break;
        await sleep(50);
      }

      while (!cancelled) {
        if (capturingRef.current || pickingRef.current || !cameraRef.current) {
          await sleep(250);
          continue;
        }

        if (wsFailed && Date.now() >= wsRetryAt) {
          await connectWs();
        }

        try {
          // shortcut: expo-camera has no raw YUV frame callback; silent downsampled takePictureAsync drives live detection until react-native-vision-camera is adopted
          const captureTask = cameraRef.current.takePictureAsync({
            quality: 0.35,
            shutterSound: false,
          });
          liveCapturePromiseRef.current = captureTask;
          const photo = await captureTask;
          if (liveCapturePromiseRef.current === captureTask) {
            liveCapturePromiseRef.current = null;
          }
          if (cancelled || !photo?.uri || capturingRef.current || pickingRef.current) {
            continue;
          }

          const compressed = await compressImage(photo.uri, 480, 0.55);
          if (cancelled || !compressed.base64 || capturingRef.current || pickingRef.current) {
            continue;
          }

          const frameData = `data:image/jpeg;base64,${compressed.base64}`;
          const sendTs = Date.now();
          let res: any = null;

          if (ws && ws.readyState === WebSocket.OPEN && !wsFailed) {
            res = await sendFrameWs(frameData, sendTs);
          }

          if (!res && !cancelled) {
            const { ok, data } = await apiDetectFrame({
              frame: frameData,
              conf: 0.35,
              imgsz: 384,
            });
            if (ok) res = data;
          }

          if (cancelled) break;

          if (res && res.status === 'success') {
            const items: RawDetection[] = Array.isArray(res.detections) ? res.detections : [];
            const sorted = [...items].sort(
              (a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0)
            );
            setLiveDetections(sorted);
            setLivePersonDetected(Boolean(res.person_detected));
            setLiveLatencyMs(Math.max(1, Date.now() - sendTs));
            lastLiveFrameRef.current = {
              uri: compressed.uri,
              base64: compressed.base64,
              detections: sorted,
              ts: Date.now(),
            };
          }
        } catch {
          liveCapturePromiseRef.current = null;
          // Transient camera/network error during flip or focus transition; back off briefly
          await sleep(400);
        }

        if (!cancelled) {
          await sleep(350);
        }
      }
    };

    runLoop();

    return () => {
      cancelled = true;
      settlePending(null);
      if (ws) {
        try {
          ws.close();
        } catch {}
        ws = null;
      }
    };
  }, [isFocused, activeTab, imageUri, cameraReady, permission?.granted, facing, compressImage]);

  const processImageUpload = async (uri: string) => {
    const reqId = ++requestIdRef.current;
    try {
      setAnalyzing(true);
      setDetections([]);
      setActiveIndex(0);
      setSaved(false);

      const manipResult = await compressImage(uri);
      if (requestIdRef.current !== reqId) return;

      // Unmount CameraView only once preview image is ready so failed compress never freezes shutter
      setCameraReady(false);
      setImageUri(manipResult.uri);
      imageBase64Ref.current = manipResult.base64 || null;

      if (!manipResult.base64) {
        showDialog({ title: 'Error', message: 'Gagal memproses data gambar.', tone: 'danger' });
        return;
      }

      // Use /detect-food/ multipart endpoint (30/min) for full AI portion & non-CSV nutrition estimation
      const { ok, data } = await apiDetectFood(manipResult.uri, 0.30, manipResult.base64);
      if (requestIdRef.current !== reqId) return;

      if (ok && data) {
        const items: RawDetection[] = Array.isArray(data.detections) ? data.detections : [];

        if (items.length === 0) {
          showDialog({
            title: data.person_detected ? 'Bukan Makanan' : 'Tidak Ada Makanan Terdeteksi',
            message: data.person_detected
              ? 'Terdeteksi wajah atau tubuh manusia. Arahkan kamera ke hidangan makanan atau cari manual.'
              : 'AI tidak menemukan makanan pada foto ini. Anda dapat mencari nama makanan secara manual di katalog gizi.',
            tone: 'warning',
            buttons: [
              { text: 'OK', style: 'cancel' },
              { text: 'Cari Manual', onPress: () => resetScan('manual') },
            ],
          });
          return;
        }

        const sorted = [...items].sort(
          (a, b) => (Number(b.confidence) || 0) - (Number(a.confidence) || 0)
        );
        const normalized = sorted.map(normalizeDetection);
        setDetections(normalized);
        setActiveIndex(0);
        setPortionGrams(normalized[0].basePortionGrams);
      } else {
        showDialog({
          title: 'Gagal Mendeteksi',
          message: data?.message || data?.error || data?.detail || 'Tidak ada makanan terdeteksi pada gambar ini.',
          tone: 'warning',
          buttons: [
            { text: 'OK', style: 'cancel' },
            { text: 'Cari Manual', onPress: () => resetScan('manual') },
          ],
        });
      }
    } catch (err) {
      if (requestIdRef.current === reqId) {
        const isAbort = err instanceof Error && err.name === 'AbortError';
        console.warn('processImageUpload failed:', err);
        showDialog({
          title: 'Error',
          message: isAbort
            ? 'Koneksi timeout saat menganalisis gambar. Pastikan internet stabil lalu coba lagi.'
            : 'Gagal memproses gambar ke server. Periksa koneksi internet dan coba lagi.',
          tone: 'danger',
        });
      }
    } finally {
      if (requestIdRef.current === reqId) {
        setAnalyzing(false);
      }
    }
  };

  const pickImage = async () => {
    pickingRef.current = true;
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        quality: 0.9,
      });

      if (!result.canceled && result.assets[0]?.uri) {
        setTorchOn(false);
        clearLiveState();
        await processImageUpload(result.assets[0].uri);
      }
    } catch {
      showDialog({ title: 'Error', message: 'Gagal membuka galeri perangkat.', tone: 'danger' });
    } finally {
      pickingRef.current = false;
    }
  };

  const toggleFacing = () => {
    setTorchOn(false);
    clearLiveState();
    setFacing((prev) => (prev === 'back' ? 'front' : 'back'));
  };

  const lockInLiveDetection = (frame = lastLiveFrameRef.current) => {
    if (!frame || frame.detections.length === 0) return false;
    const normalized = frame.detections.map(normalizeDetection);
    if (normalized.some((item) => item.nutritionUnavailable)) return false;

    requestIdRef.current += 1;
    setTorchOn(false);
    setCameraReady(false);
    setImageUri(frame.uri);
    imageBase64Ref.current = frame.base64;
    setDetections(normalized);
    setActiveIndex(0);
    setPortionGrams(normalized[0].basePortionGrams);
    setPortionDraft(null);
    setSaved(false);
    clearLiveState();
    return true;
  };

  const captureRealtime = async () => {
    if (!cameraRef.current || !cameraReady || capturing || capturingRef.current) return;

    // Instant lock-in if real-time detection just identified a dish with nutrition data
    const freshFrame = lastLiveFrameRef.current;
    if (freshFrame && Date.now() - freshFrame.ts < 2000 && lockInLiveDetection(freshFrame)) {
      return;
    }

    capturingRef.current = true;
    setCapturing(true);
    try {
      // Wait for any in-flight background live frame capture so Android CameraX never overlaps takePictureAsync
      if (liveCapturePromiseRef.current) {
        await liveCapturePromiseRef.current.catch(() => {});
      }
      if (!cameraRef.current) return;
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.8,
        shutterSound: false,
      });
      if (photo?.uri) {
        setTorchOn(false);
        clearLiveState();
        await processImageUpload(photo.uri);
      }
    } catch {
      showDialog({ title: 'Error', message: 'Gagal mengambil gambar dari kamera.', tone: 'danger' });
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  };

  const adjustPortion = (delta: number) => {
    setSaved(false);
    setPortionDraft(null);
    setPortionGrams((prev) =>
      Math.min(MAX_PORTION_GRAMS, Math.max(MIN_PORTION_GRAMS, prev + delta))
    );
  };

  const applyPresetPortion = (grams: number) => {
    setSaved(false);
    setPortionDraft(null);
    setPortionGrams(grams);
  };

  const commitPortionDraft = () => {
    if (portionDraft === null) return;
    const parsed = Number(portionDraft);
    if (portionDraft.trim() !== '' && Number.isFinite(parsed)) {
      setSaved(false);
      setPortionGrams(Math.min(MAX_PORTION_GRAMS, Math.max(MIN_PORTION_GRAMS, Math.round(parsed))));
    }
    setPortionDraft(null);
  };

  const selectDetection = (idx: number) => {
    const target = detections[idx];
    if (!target) return;
    setActiveIndex(idx);
    setPortionGrams(target.basePortionGrams);
    setPortionDraft(null);
    setSaved(false);
  };

  const scale100 = portionGrams / 100;
  const ratio = detection ? portionGrams / Math.max(1, detection.basePortionGrams) : 1;
  const currentCals = detection
    ? Math.round(detection.per100g ? detection.per100g.calories * scale100 : detection.calories * ratio)
    : 0;
  const currentProt = detection
    ? round1(detection.per100g ? detection.per100g.protein * scale100 : detection.protein * ratio)
    : 0;
  const currentCarbs = detection
    ? round1(detection.per100g ? detection.per100g.carbs * scale100 : detection.carbs * ratio)
    : 0;
  const currentFat = detection
    ? round1(detection.per100g ? detection.per100g.fat * scale100 : detection.fat * ratio)
    : 0;
  const currentFiber = detection
    ? round1(detection.per100g ? detection.per100g.fiber * scale100 : detection.fiber * ratio)
    : 0;
  const currentSugar = detection
    ? round1(detection.per100g ? detection.per100g.sugar * scale100 : detection.sugar * ratio)
    : 0;

  const handleSaveToJournal = async () => {
    if (!detection || saving || saved || detection.nutritionUnavailable) return;
    setSaving(true);

    try {
      const { ok, data } = await apiCreateFoodRecord({
        food_name: detection.food_name,
        calories: currentCals,
        protein: currentProt,
        carbs: currentCarbs,
        fat: currentFat,
        fiber: currentFiber,
        sugar: currentSugar,
        consumed_at: new Date().toISOString(),
        image_url: imageBase64Ref.current
          ? `data:image/jpeg;base64,${imageBase64Ref.current}`
          : undefined,
      });

      if (ok) {
        setSaved(true);
        showDialog({
          title: 'Berhasil Disimpan',
          message: 'Makanan berhasil dicatat ke riwayat harian Anda.',
          tone: 'success',
          buttons: [
            { text: 'Tutup', style: 'cancel' },
            {
              text: 'Lihat Dashboard',
              onPress: () => router.push('/(tabs)'),
            },
          ],
        });
      } else {
        showDialog({
          title: 'Error',
          message: data?.error || data?.detail || 'Gagal menyimpan makanan ke jurnal.',
          tone: 'danger',
        });
      }
    } catch {
      showDialog({
        title: 'Koneksi Error',
        message: 'Terjadi kesalahan jaringan.',
        tone: 'danger',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTabChange = (tab: 'realtime' | 'manual') => {
    if (tab === 'realtime' && activeTab === 'realtime' && !imageUri) return;
    if (tab === 'manual' && activeTab === 'manual') return;
    resetScan(tab);
  };

  const topLiveDetection = liveDetections[0] ?? null;
  const topLiveLabel = topLiveDetection
    ? topLiveDetection.nutrition?.source === 'nutritionist' && topLiveDetection.food_name
      ? topLiveDetection.food_name
      : formatFoodLabel(topLiveDetection.food_name || topLiveDetection.raw_label || 'Makanan')
    : '';

  const handleSelectManualFood = (item: CatalogFoodItem) => {
    const mapped = catalogItemToDetection(item);
    imageBase64Ref.current = null;
    setImageUri(null);
    setDetections([mapped]);
    setActiveIndex(0);
    setPortionGrams(mapped.basePortionGrams);
    setPortionDraft(null);
    setSaved(false);
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  };

  const handleBackToManualSearch = () => {
    setDetections([]);
    setActiveIndex(0);
    setPortionDraft(null);
    setSaved(false);
  };

  return (
    <KeyboardAwareScrollView
      ref={scrollRef}
      containerStyle={styles.container}
      style={styles.container}
      contentContainerStyle={styles.scrollContent}
      showsVerticalScrollIndicator={false}
      extraScrollHeight={36}
    >
      {/* Crisp White Top Bar */}
      <View style={[styles.topHeader, { paddingTop: Math.max(insets.top + 14, 48) }]}>
        <Text style={styles.headerTitle}>Input Makanan</Text>
        <Text style={styles.headerSubtitle}>
          Deteksi kamera real-time, unggah media, atau cari manual dari katalog gizi tervalidasi.
        </Text>

        <AnimatedSegmentedTabs
          items={SCAN_TABS}
          activeKey={activeTab}
          onChange={handleTabChange}
          style={styles.tabContainer}
        />
      </View>

      <AnimatedSwitchPanel activeKey={activeTab} style={styles.body}>
        {activeTab === 'manual' ? (
          detection ? (
            <View style={styles.manualSelectedBar}>
              <Text style={styles.manualSelectedHint}>Langkah 2: Atur porsi & simpan</Text>
              <TouchableOpacity
                style={styles.manualChangeBtn}
                onPress={handleBackToManualSearch}
                accessibilityRole="button"
                activeOpacity={0.8}
              >
                <Feather name="arrow-left" size={14} color={Colors.primary} />
                <Text style={styles.manualChangeBtnText}>Ganti Makanan</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <ManualFoodTab
              query={manualQuery}
              onChangeQuery={setManualQuery}
              onSelectFood={handleSelectManualFood}
            />
          )
        ) : imageUri ? (
          <View style={styles.sectionStack}>
            <View style={styles.previewCard}>
              <Image source={{ uri: imageUri }} style={styles.previewImage} resizeMode="cover" />
              {analyzing && (
                <View style={styles.analyzingOverlay}>
                  <ActivityIndicator size="large" color="#FFFFFF" />
                  <Text style={styles.analyzingText}>Menganalisis Makanan dengan YOLOv8 AI...</Text>
                </View>
              )}
            </View>

            {!analyzing && (
              <View style={styles.buttonRow}>
                <TouchableOpacity
                  style={styles.outlineBtnCompact}
                  onPress={() => resetScan('realtime')}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                >
                  <Feather name="camera" size={15} color={Colors.primary} />
                  <Text style={styles.outlineBtnText}>Pindai Ulang</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.outlineBtnCompact}
                  onPress={pickImage}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                >
                  <Feather name="image" size={15} color={Colors.primary} />
                  <Text style={styles.outlineBtnText}>Unggah Media</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        ) : (
          <View style={styles.cameraSection}>
            <View style={styles.cameraContainer}>
              {!permission ? (
                <View style={styles.permissionCard}>
                  <ActivityIndicator size="large" color={Colors.primary} />
                </View>
              ) : !permission.granted ? (
                <View style={styles.permissionCard}>
                  <View style={styles.permissionIconCircle}>
                    <Feather name="camera-off" size={30} color={Colors.textMuted} />
                  </View>
                  <Text style={styles.permissionTitle}>Izin Kamera Diperlukan</Text>
                  <Text style={styles.permissionSubtitle}>
                    {permission.canAskAgain
                      ? 'Izinkan akses kamera untuk deteksi makanan secara real-time.'
                      : 'Akses kamera diblokir. Aktifkan izin kamera lewat Pengaturan perangkat.'}
                  </Text>
                  <PrimaryButton
                    label={permission.canAskAgain ? 'Izinkan Kamera' : 'Buka Pengaturan'}
                    icon={permission.canAskAgain ? 'camera' : 'settings'}
                    onPress={handleRequestCamera}
                    style={{ width: '100%' }}
                  />
                  <TouchableOpacity
                    style={[styles.outlineBtn, { width: '100%' }]}
                    onPress={pickImage}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                  >
                    <Feather name="image" size={17} color={Colors.primary} />
                    <Text style={styles.outlineBtnText}>Unggah Media dari Galeri</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <View style={styles.viewfinderWrapper}>
                  {isFocused && (
                    <CameraView
                      ref={cameraRef}
                      style={StyleSheet.absoluteFill}
                      facing={facing}
                      enableTorch={facing === 'back' && torchOn}
                      animateShutter={false}
                      onCameraReady={() => setCameraReady(true)}
                    />
                  )}

                  {/* Real-Time Bounding Box Overlay */}
                  <View style={StyleSheet.absoluteFill} pointerEvents="none">
                    {liveDetections.map((det, idx) => {
                      const box = det.bbox_normalized;
                      if (!box || box.length < 4) return null;
                      const nx1 = Math.max(0, Math.min(1, box[0]));
                      const ny1 = Math.max(0, Math.min(1, box[1]));
                      const nx2 = Math.max(0, Math.min(1, box[2]));
                      const ny2 = Math.max(0, Math.min(1, box[3]));
                      const widthPct = Math.max(0, (nx2 - nx1) * 100);
                      const heightPct = Math.max(0, (ny2 - ny1) * 100);
                      if (widthPct < 1 || heightPct < 1) return null;
                      const leftPct = (facing === 'front' ? 1 - nx2 : nx1) * 100;
                      const topPct = ny1 * 100;
                      const accent = LIVE_BOX_COLORS[(det.class_id ?? idx) % LIVE_BOX_COLORS.length];
                      const label =
                        det.nutrition?.source === 'nutritionist' && det.food_name
                          ? det.food_name
                          : formatFoodLabel(det.food_name || det.raw_label || 'Makanan');
                      const confPct = Math.round(Number(det.confidence) || 0);
                      const cal = det.nutrition?.calories ? Math.round(Number(det.nutrition.calories)) : 0;

                      return (
                        <View
                          key={`${label}-${idx}`}
                          style={[
                            styles.liveBox,
                            {
                              left: `${leftPct}%`,
                              top: `${topPct}%`,
                              width: `${widthPct}%`,
                              height: `${heightPct}%`,
                              borderColor: accent,
                            },
                          ]}
                        >
                          <View
                            style={[
                              styles.liveBoxLabel,
                              { backgroundColor: accent, top: topPct < 8 ? 2 : -22 },
                            ]}
                          >
                            <Text style={styles.liveBoxLabelText} numberOfLines={1}>
                              {label} {confPct}%{cal > 0 ? ` • ${cal} kkal` : ''}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </View>

                  <View style={styles.cameraOverlay} pointerEvents="box-none">
                    <View style={styles.cameraTopBar}>
                      <View style={styles.liveStatusPill}>
                        <View style={styles.liveDot} />
                        <Text style={styles.liveStatusText}>LIVE</Text>
                        {liveLatencyMs > 0 && (
                          <Text style={styles.liveLatencyText}>{liveLatencyMs}ms</Text>
                        )}
                      </View>
                      {facing === 'back' ? (
                        <TouchableOpacity
                          style={[styles.torchBtn, torchOn && styles.torchBtnActive]}
                          onPress={() => setTorchOn((v) => !v)}
                          accessibilityRole="button"
                          accessibilityLabel={torchOn ? 'Matikan lampu kilat' : 'Nyalakan lampu kilat'}
                          activeOpacity={0.8}
                        >
                          <Feather name="zap" size={18} color={torchOn ? Colors.primary : '#FFFFFF'} />
                        </TouchableOpacity>
                      ) : (
                        <View style={styles.topBarSpacer} />
                      )}
                    </View>

                    <View style={styles.cameraBottomStack} pointerEvents="box-none">
                      {topLiveDetection ? (
                        <TouchableOpacity
                          style={styles.liveBannerDetected}
                          onPress={() => {
                            if (!lockInLiveDetection()) {
                              captureRealtime();
                            }
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`Analisis ${topLiveLabel}`}
                          activeOpacity={0.88}
                        >
                          <View style={styles.liveBannerLeft}>
                            <View style={styles.liveDot} />
                            <Text style={styles.liveBannerName} numberOfLines={1}>
                              {topLiveLabel}
                            </Text>
                            <Text style={styles.liveBannerMeta}>
                              {Math.round(Number(topLiveDetection.confidence) || 0)}%
                            </Text>
                            {Boolean(topLiveDetection.nutrition?.calories) && (
                              <Text style={styles.liveBannerCal}>
                                {Math.round(Number(topLiveDetection.nutrition?.calories))} kkal
                              </Text>
                            )}
                          </View>
                          <Text style={styles.liveBannerAction}>Detail →</Text>
                        </TouchableOpacity>
                      ) : livePersonDetected ? (
                        <View style={styles.liveBannerWarn}>
                          <Text style={styles.liveBannerWarnText}>
                            Wajah terdeteksi — Arahkan kamera ke makanan
                          </Text>
                        </View>
                      ) : (
                        <View style={styles.cameraHintPill}>
                          <Text style={styles.cameraHintText}>
                            {capturing
                              ? 'Mengambil frame...'
                              : 'Arahkan kamera ke hidangan makanan'}
                          </Text>
                        </View>
                      )}

                      <View style={styles.cameraBottomBar}>
                        <TouchableOpacity
                          style={styles.sideActionBtn}
                          onPress={pickImage}
                          accessibilityRole="button"
                          accessibilityLabel="Unggah media dari galeri"
                          activeOpacity={0.82}
                        >
                          <Feather name="image" size={20} color="#FFFFFF" />
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={[styles.captureCircle, (!cameraReady || capturing) && styles.btnDisabled]}
                          onPress={captureRealtime}
                          disabled={!cameraReady || capturing}
                          accessibilityRole="button"
                          accessibilityLabel="Tangkap dan analisis makanan"
                          activeOpacity={0.85}
                        >
                          <View style={styles.captureInnerCircle}>
                            {capturing && <ActivityIndicator size="small" color={Colors.primary} />}
                          </View>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={styles.sideActionBtn}
                          onPress={toggleFacing}
                          accessibilityRole="button"
                          accessibilityLabel="Ganti kamera depan atau belakang"
                          activeOpacity={0.82}
                        >
                          <Feather name="refresh-cw" size={19} color="#FFFFFF" />
                        </TouchableOpacity>
                      </View>
                    </View>
                  </View>
                </View>
              )}
            </View>
            {permission?.granted && (
              <Text style={styles.cameraFooterHint}>
                Deteksi berjalan otomatis. Ketuk hasil atau tombol tangkap untuk melihat detail nutrisi, atau ikon kiri bawah untuk unggah media.
              </Text>
            )}
          </View>
        )}

        {detection && !analyzing && (
          <View style={styles.resultCard}>
            {detections.length > 1 && (
              <View style={styles.dishChipsRow}>
                {detections.map((item, idx) => {
                  const isSelected = idx === activeIndex;
                  return (
                    <TouchableOpacity
                      key={`${item.food_name}-${idx}`}
                      style={[styles.dishChip, isSelected && styles.dishChipActive]}
                      onPress={() => selectDetection(idx)}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      activeOpacity={0.8}
                    >
                      <Text style={[styles.dishChipText, isSelected && styles.dishChipTextActive]}>
                        {item.food_name} ({item.confidence}%)
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}

            <View style={styles.resultHeader}>
              <View style={styles.foodTitleContainer}>
                <Text style={styles.foodTitle}>{detection.food_name}</Text>
                <Text style={styles.portionLabel}>
                  {portionGrams} gram (standar {detection.basePortionGrams}g)
                </Text>
              </View>
              <View style={styles.confidenceBadge}>
                <Feather name="check" size={13} color={Colors.primary} />
                <Text style={styles.confidenceText}>
                  {detection.validatedBadge || `${detection.confidence}% akurat`}
                </Text>
              </View>
            </View>

            <View style={styles.calorieSection}>
              <View style={styles.calorieBadge}>
                <Text style={styles.calorieVal}>{currentCals}</Text>
                <Text style={styles.calorieUnit}>kkal</Text>
              </View>
              <View style={styles.tagsContainer}>
                {detection.tags.map((tag, i) => (
                  <View
                    key={`${tag}-${i}`}
                    style={[styles.tagBadge, detection.nutritionUnavailable && styles.tagBadgeWarn]}
                  >
                    <Text
                      style={[styles.tagText, detection.nutritionUnavailable && styles.tagTextWarn]}
                    >
                      {tag}
                    </Text>
                  </View>
                ))}
              </View>
            </View>

            {detection.nutritionUnavailable && (
              <View style={styles.warningCard}>
                <Feather name="alert-triangle" size={18} color={Colors.warning} />
                <View style={styles.warningContent}>
                  <Text style={styles.warningTitle}>Data Nutrisi Tidak Tersedia</Text>
                  <Text style={styles.warningText}>
                    Estimasi gizi tidak dapat diambil saat ini. Ambil foto ulang untuk mencoba kembali.
                  </Text>
                </View>
              </View>
            )}

            {!detection.nutritionUnavailable && (
              <View style={styles.portionAdjusterCard}>
                <Text style={styles.portionAdjusterTitle}>Berat Porsi Makanan (gram)</Text>
                <View style={styles.portionControlRow}>
                  <TouchableOpacity
                    style={styles.portionStepBtn}
                    onPress={() => adjustPortion(-10)}
                    accessibilityRole="button"
                    accessibilityLabel="Kurangi porsi 10 gram"
                    activeOpacity={0.8}
                  >
                    <Feather name="minus" size={18} color={Colors.primary} />
                  </TouchableOpacity>
                  <TextInput
                    style={styles.portionInput}
                    keyboardType="numeric"
                    accessibilityLabel="Berat porsi makanan dalam gram"
                    value={portionDraft ?? String(portionGrams)}
                    onChangeText={(raw) => {
                      const clean = raw.replace(/[^0-9]/g, '');
                      setPortionDraft(clean);
                      const n = Number(clean);
                      if (clean !== '' && Number.isFinite(n) && n >= MIN_PORTION_GRAMS && n <= MAX_PORTION_GRAMS) {
                        setSaved(false);
                        setPortionGrams(Math.round(n));
                      }
                    }}
                    onEndEditing={commitPortionDraft}
                    onBlur={commitPortionDraft}
                  />
                  <TouchableOpacity
                    style={styles.portionStepBtn}
                    onPress={() => adjustPortion(10)}
                    accessibilityRole="button"
                    accessibilityLabel="Tambah porsi 10 gram"
                    activeOpacity={0.8}
                  >
                    <Feather name="plus" size={18} color={Colors.primary} />
                  </TouchableOpacity>
                </View>
                <View style={styles.portionPresetsRow}>
                  {PORTION_PRESETS.map((preset) => {
                    const activePreset = portionGrams === preset && portionDraft === null;
                    return (
                      <TouchableOpacity
                        key={preset}
                        style={[styles.portionPresetChip, activePreset && styles.portionPresetChipActive]}
                        onPress={() => applyPresetPortion(preset)}
                        accessibilityRole="button"
                        activeOpacity={0.8}
                      >
                        <Text style={[styles.portionPresetText, activePreset && styles.portionPresetTextActive]}>
                          {preset}g
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}

            <View style={styles.nutrientsList}>
              <Text style={styles.nutrientsTitle}>Detail Nutrisi</Text>

              <View style={styles.nutrientRow}>
                <Text style={styles.nutrientName}>Protein</Text>
                <View style={styles.nutrientTrack}>
                  <View
                    style={[
                      styles.nutrientFill,
                      { width: `${Math.min((currentProt / 50) * 100, 100)}%`, backgroundColor: Colors.primary },
                    ]}
                  />
                </View>
                <Text style={styles.nutrientVal}>{currentProt} g</Text>
              </View>

              <View style={styles.nutrientRow}>
                <Text style={styles.nutrientName}>Karbohidrat</Text>
                <View style={styles.nutrientTrack}>
                  <View
                    style={[
                      styles.nutrientFill,
                      { width: `${Math.min((currentCarbs / 300) * 100, 100)}%`, backgroundColor: '#D97706' },
                    ]}
                  />
                </View>
                <Text style={styles.nutrientVal}>{currentCarbs} g</Text>
              </View>

              <View style={styles.nutrientRow}>
                <Text style={styles.nutrientName}>Lemak</Text>
                <View style={styles.nutrientTrack}>
                  <View
                    style={[
                      styles.nutrientFill,
                      { width: `${Math.min((currentFat / 65) * 100, 100)}%`, backgroundColor: Colors.error },
                    ]}
                  />
                </View>
                <Text style={styles.nutrientVal}>{currentFat} g</Text>
              </View>

              <View style={styles.nutrientRow}>
                <Text style={styles.nutrientName}>Serat</Text>
                <View style={styles.nutrientTrack}>
                  <View
                    style={[
                      styles.nutrientFill,
                      { width: `${Math.min((currentFiber / 25) * 100, 100)}%`, backgroundColor: Colors.info },
                    ]}
                  />
                </View>
                <Text style={styles.nutrientVal}>{currentFiber} g</Text>
              </View>

              <View style={styles.nutrientRow}>
                <Text style={styles.nutrientName}>Gula</Text>
                <View style={styles.nutrientTrack}>
                  <View
                    style={[
                      styles.nutrientFill,
                      { width: `${Math.min((currentSugar / 50) * 100, 100)}%`, backgroundColor: '#9D174D' },
                    ]}
                  />
                </View>
                <Text style={styles.nutrientVal}>{currentSugar} g</Text>
              </View>
            </View>

            <View style={styles.recoCard}>
              <Feather name="info" size={18} color={Colors.primary} style={styles.recoIcon} />
              <View style={styles.recoContent}>
                <Text style={styles.recoTitle}>Rekomendasi NutriCoach</Text>
                <Text style={styles.recoText}>{detection.recommendation}</Text>
              </View>
            </View>

            <View style={styles.resultActions}>
              <PrimaryButton
                label={saved ? 'Tersimpan' : 'Simpan ke Riwayat'}
                icon="check"
                onPress={handleSaveToJournal}
                loading={saving}
                disabled={saved || detection.nutritionUnavailable}
              />

              <TouchableOpacity
                style={styles.resetBtn}
                onPress={() =>
                  activeTab === 'manual' ? handleBackToManualSearch() : resetScan('realtime')
                }
                accessibilityRole="button"
                activeOpacity={0.85}
              >
                <Feather name="rotate-ccw" size={15} color={Colors.textSecondary} />
                <Text style={styles.resetBtnText}>
                  {activeTab === 'manual' ? 'Pilih Makanan Lain' : 'Foto Ulang'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      </AnimatedSwitchPanel>
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.surface,
  },
  scrollContent: {
    paddingBottom: 44,
  },
  topHeader: {
    backgroundColor: Colors.surfaceCard,
    paddingHorizontal: 18,
    paddingBottom: 16,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    gap: 6,
  },
  headerTitle: {
    fontSize: 21,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  headerSubtitle: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    lineHeight: 19,
  },
  tabContainer: {
    marginTop: 8,
  },
  body: {
    paddingHorizontal: 16,
    paddingTop: 16,
    gap: 16,
  },
  sectionStack: {
    gap: 12,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 10,
    width: '100%',
  },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1.5,
    borderColor: Colors.primary,
    borderRadius: 10,
    height: 50,
  },
  outlineBtnCompact: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1.5,
    borderColor: Colors.primary,
    borderRadius: 10,
    height: 46,
  },
  outlineBtnText: {
    fontSize: 14,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  previewCard: {
    borderRadius: 14,
    overflow: 'hidden',
    height: 240,
    backgroundColor: '#000',
  },
  previewImage: {
    width: '100%',
    height: '100%',
  },
  analyzingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(17,20,17,0.68)',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
  },
  analyzingText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontFamily: Fonts.medium,
    textAlign: 'center',
  },
  cameraSection: {
    gap: 10,
  },
  cameraContainer: {
    height: 430,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#000',
  },
  permissionCard: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: Colors.surfaceCard,
    padding: 24,
    gap: 10,
  },
  permissionIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: Colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  permissionTitle: {
    fontSize: 16,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  permissionSubtitle: {
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    textAlign: 'center',
    marginBottom: 6,
  },
  viewfinderWrapper: {
    flex: 1,
    position: 'relative',
  },
  cameraOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  cameraTopBar: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  topBarSpacer: {
    width: 44,
    height: 44,
  },
  liveStatusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(17,20,17,0.68)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#34D399',
  },
  liveStatusText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontFamily: Fonts.bold,
    letterSpacing: 0.6,
  },
  liveLatencyText: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 11,
    fontFamily: Fonts.regular,
  },
  cameraHintPill: {
    backgroundColor: 'rgba(17,20,17,0.64)',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  cameraHintText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontFamily: Fonts.medium,
  },
  torchBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(17,20,17,0.6)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  torchBtnActive: {
    backgroundColor: Colors.primaryLight,
  },
  liveBox: {
    position: 'absolute',
    borderWidth: 2,
    borderRadius: 8,
    backgroundColor: 'rgba(76,175,80,0.12)',
  },
  liveBoxLabel: {
    position: 'absolute',
    top: -22,
    left: -2,
    maxWidth: 220,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
  },
  liveBoxLabelText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontFamily: Fonts.semiBold,
  },
  cameraBottomStack: {
    width: '100%',
    alignItems: 'center',
    gap: 12,
  },
  liveBannerDetected: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: 'rgba(20,54,37,0.92)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  liveBannerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  liveBannerName: {
    color: '#FFFFFF',
    fontSize: 13,
    fontFamily: Fonts.bold,
    flexShrink: 1,
  },
  liveBannerMeta: {
    color: 'rgba(255,255,255,0.8)',
    fontSize: 12,
    fontFamily: Fonts.medium,
  },
  liveBannerCal: {
    color: '#A7F3D0',
    fontSize: 12,
    fontFamily: Fonts.semiBold,
  },
  liveBannerAction: {
    color: '#FFFFFF',
    fontSize: 12,
    fontFamily: Fonts.semiBold,
  },
  liveBannerWarn: {
    backgroundColor: 'rgba(120,53,15,0.88)',
    borderWidth: 1,
    borderColor: 'rgba(251,191,36,0.35)',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  liveBannerWarnText: {
    color: '#FEF3C7',
    fontSize: 12,
    fontFamily: Fonts.medium,
  },
  cameraBottomBar: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
  },
  sideActionBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(17,20,17,0.62)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.22)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  captureCircle: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: 'rgba(255,255,255,0.32)',
    borderWidth: 2.5,
    borderColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  captureInnerCircle: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
  },
  cameraFooterHint: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
    textAlign: 'center',
  },
  resultCard: {
    backgroundColor: Colors.surfaceCard,
    borderRadius: 14,
    padding: 18,
    gap: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 2,
  },
  dishChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  dishChip: {
    paddingHorizontal: 12,
    minHeight: 38,
    justifyContent: 'center',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  dishChipActive: {
    borderColor: Colors.primaryUi,
    backgroundColor: Colors.primaryLight,
  },
  dishChipText: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  dishChipTextActive: {
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  resultHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 10,
  },
  foodTitleContainer: {
    gap: 2,
    flex: 1,
  },
  foodTitle: {
    fontSize: 19,
    fontFamily: Fonts.bold,
    color: Colors.text,
  },
  portionLabel: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.textMuted,
  },
  confidenceBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: Colors.primaryLight,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  confidenceText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  calorieSection: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  calorieBadge: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 4,
  },
  calorieVal: {
    fontSize: 28,
    fontFamily: Fonts.bold,
    color: Colors.primary,
  },
  calorieUnit: {
    fontSize: 13,
    fontFamily: Fonts.medium,
    color: Colors.textMuted,
  },
  tagsContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    flex: 1,
  },
  tagBadge: {
    backgroundColor: Colors.surface,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
  },
  tagBadgeWarn: {
    backgroundColor: Colors.warningContainer,
  },
  tagText: {
    fontSize: 11,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  tagTextWarn: {
    color: Colors.warning,
    fontFamily: Fonts.semiBold,
  },
  warningCard: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: Colors.warningContainer,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    borderRadius: 10,
    padding: 12,
    alignItems: 'flex-start',
  },
  warningContent: {
    flex: 1,
    gap: 2,
  },
  warningTitle: {
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: Colors.warning,
  },
  warningText: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.warning,
    lineHeight: 18,
  },
  manualSelectedBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    backgroundColor: Colors.surfaceCard,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  manualSelectedHint: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  manualChangeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 8,
    backgroundColor: Colors.primaryLight,
  },
  manualChangeBtnText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  portionAdjusterCard: {
    backgroundColor: Colors.surface,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  portionAdjusterTitle: {
    fontSize: 12,
    fontFamily: Fonts.medium,
    color: Colors.textSecondary,
  },
  portionControlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  portionStepBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1,
    borderColor: Colors.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  portionInput: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1,
    borderColor: Colors.border,
    textAlign: 'center',
    fontSize: 16,
    fontFamily: Fonts.bold,
    color: Colors.text,
  },
  portionPresetsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  portionPresetChip: {
    flex: 1,
    minHeight: 44,
    borderRadius: 8,
    backgroundColor: Colors.surfaceCard,
    borderWidth: 1,
    borderColor: Colors.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  portionPresetChipActive: {
    borderColor: Colors.primary,
    backgroundColor: Colors.primaryLight,
  },
  portionPresetText: {
    fontSize: 12,
    fontFamily: Fonts.semiBold,
    color: Colors.textSecondary,
  },
  portionPresetTextActive: {
    color: Colors.primary,
  },
  nutrientsList: {
    gap: 10,
  },
  nutrientsTitle: {
    fontSize: 15,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  nutrientRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  nutrientName: {
    width: 88,
    fontSize: 13,
    fontFamily: Fonts.regular,
    color: Colors.textSecondary,
  },
  nutrientTrack: {
    flex: 1,
    height: 7,
    backgroundColor: Colors.surface,
    borderRadius: 999,
    overflow: 'hidden',
  },
  nutrientFill: {
    height: '100%',
    borderRadius: 999,
  },
  nutrientVal: {
    width: 56,
    textAlign: 'right',
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: Colors.text,
  },
  recoCard: {
    flexDirection: 'row',
    gap: 12,
    backgroundColor: Colors.primaryLight,
    borderRadius: 10,
    padding: 14,
    alignItems: 'flex-start',
  },
  recoIcon: {
    marginTop: 2,
  },
  recoContent: {
    flex: 1,
    gap: 2,
  },
  recoTitle: {
    fontSize: 13,
    fontFamily: Fonts.semiBold,
    color: Colors.primary,
  },
  recoText: {
    fontSize: 12,
    fontFamily: Fonts.regular,
    color: Colors.primaryDark,
    lineHeight: 18,
  },
  resultActions: {
    gap: 10,
    marginTop: 4,
  },
  btnDisabled: {
    opacity: 0.55,
  },
  resetBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: 10,
    height: 46,
  },
  resetBtnText: {
    color: Colors.textSecondary,
    fontSize: 14,
    fontFamily: Fonts.medium,
  },
});

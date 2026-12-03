import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import { useCameraStream } from "./useCameraStream";
import { useVideoAnalysis } from "./useVideoAnalysis";
import {
  AnalysisResult,
  DetectionBox,
  drawDetections,
} from "@/lib/food-detection";
import {
  MAX_PORTION_GRAMS,
  MIN_PORTION_GRAMS,
  buildAnalysisResultFromCatalog,
  buildAnalysisResultFromDetection,
  scaleAnalysisResultByGrams,
} from "@/lib/food-analysis-utils";
import { type CatalogFoodItem, apiCreateFoodRecord, apiDetectFood } from "@/lib/api";

// Decode canvas data URLs in memory so CSP connect-src ('self' ws: wss:) never blocks camera snapshots
function dataUrlToFile(dataUrl: string, fileName: string): File {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Format data gambar tidak valid.");
  }
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = /data:([^;]+);base64/i.exec(header);
  const mimeType = mimeMatch?.[1] || "image/jpeg";
  const bin = atob(dataUrl.slice(commaIdx + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new File([bytes], fileName, { type: mimeType });
}

export function useFoodAnalysis() {
  const camera = useCameraStream();
  const video = useVideoAnalysis();

  const [inputMode, setInputMode] = useState<"ai" | "manual">("ai");
  const [cameraPaused, setCameraPaused] = useState(false);
  const [selectedCatalogFood, setSelectedCatalogFood] = useState<CatalogFoodItem | null>(null);

  const [selectedImage, setSelectedImage] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState("");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [uploadDetections, setUploadDetections] = useState<DetectionBox[]>([]);
  const [dragActive, setDragActive] = useState(false);

  const [baseResult, setBaseResult] = useState<AnalysisResult | null>(null);
  const [portionGrams, setPortionGrams] = useState<number>(100);
  const [saveStatus, setSaveStatus] = useState<"" | "saving" | "saved">("");

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraCaptureInputRef = useRef<HTMLInputElement>(null);
  const uploadCanvasRef = useRef<HTMLCanvasElement>(null);

  // Derived scaled result — single source of truth for both AI detection & manual catalog
  const result = useMemo(
    () => (baseResult ? scaleAnalysisResultByGrams(baseResult, portionGrams) : null),
    [baseResult, portionGrams]
  );

  const basePortionGrams = baseResult?.baseNutrition.servingGrams ?? 100;

  const topUploadDetection = useMemo(() => {
    if (uploadDetections.length === 0) return null;
    return [...uploadDetections].sort((a, b) => b.confidence - a.confidence)[0];
  }, [uploadDetections]);

  const applyBaseResult = useCallback((next: AnalysisResult) => {
    setBaseResult(next);
    setPortionGrams(next.portionGrams);
    setSaveStatus("");
  }, []);

  const updatePortionGrams = useCallback((grams: number) => {
    if (!Number.isFinite(grams)) return;
    const clamped = Math.max(MIN_PORTION_GRAMS, Math.min(MAX_PORTION_GRAMS, Math.round(grams)));
    setPortionGrams(clamped);
    setSaveStatus("");
  }, []);

  const resetAll = useCallback(() => {
    camera.stopCameraStream();
    camera.setCameraError(null);
    video.resetVideo();
    setCameraPaused(false);
    setSelectedImage(null);
    setSelectedFile(null);
    setFileName("");
    setSelectedCatalogFood(null);
    setBaseResult(null);
    setPortionGrams(100);
    setSaveStatus("");
    setUploadDetections([]);
  }, [camera, video]);

  const openCamera = useCallback(() => {
    video.resetVideo();
    setSelectedImage(null);
    setSelectedFile(null);
    setFileName("");
    setUploadDetections([]);
    setBaseResult(null);
    setSaveStatus("");
    setCameraPaused(false);
    camera.startCamera();
  }, [camera, video]);

  const pauseCamera = useCallback(() => {
    setCameraPaused(true);
    camera.stopCameraStream();
  }, [camera]);

  // Auto-open real-time camera preview whenever AI mode has no active photo/video
  const { startCamera } = camera;
  const { cameraActive, cameraLoading, cameraError } = camera.state;
  const hasVideo = Boolean(video.state.videoSrc);

  useEffect(() => {
    if (
      inputMode === "ai" &&
      !selectedImage &&
      !hasVideo &&
      !cameraPaused &&
      !cameraActive &&
      !cameraLoading &&
      !cameraError
    ) {
      startCamera();
    }
  }, [inputMode, selectedImage, hasVideo, cameraPaused, cameraActive, cameraLoading, cameraError, startCamera]);

  useEffect(() => {
    if (!cameraActive) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") pauseCamera();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cameraActive, pauseCamera]);

  const switchInputMode = useCallback(
    (mode: "ai" | "manual") => {
      if (mode === inputMode) return;
      camera.stopCameraStream();
      camera.setCameraError(null);
      video.resetVideo();
      setCameraPaused(false);
      setSelectedImage(null);
      setSelectedFile(null);
      setFileName("");
      setUploadDetections([]);
      setSelectedCatalogFood(null);
      setBaseResult(null);
      setPortionGrams(100);
      setSaveStatus("");
      setInputMode(mode);
    },
    [inputMode, camera, video]
  );

  const selectCatalogFood = useCallback(
    (item: CatalogFoodItem) => {
      setSelectedCatalogFood(item);
      applyBaseResult(buildAnalysisResultFromCatalog(item));
    },
    [applyBaseResult]
  );

  const handleFile = useCallback(
    (file: File) => {
      if (file.type.startsWith("image/")) {
        camera.stopCameraStream();
        camera.setCameraError(null);
        video.resetVideo();
        setFileName(file.name);
        setSelectedFile(file);
        const reader = new FileReader();
        reader.onload = (e) => {
          setSelectedImage(e.target?.result as string);
          setBaseResult(null);
          setSaveStatus("");
          setUploadDetections([]);
        };
        reader.readAsDataURL(file);
      } else if (file.type.startsWith("video/")) {
        camera.stopCameraStream();
        camera.setCameraError(null);
        setSelectedImage(null);
        setSelectedFile(null);
        setUploadDetections([]);
        setBaseResult(null);
        setSaveStatus("");
        video.handleVideoFile(file);
      }
    },
    [camera, video]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragActive(false);
      if (e.dataTransfer.files?.[0]) handleFile(e.dataTransfer.files[0]);
    },
    [handleFile]
  );

  const analyzeFile = useCallback(
    async (file: File) => {
      setIsAnalyzing(true);
      setBaseResult(null);
      setUploadDetections([]);

      try {
        const formData = new FormData();
        formData.append("image", file);

        const { ok, data } = await apiDetectFood(formData, false);
        const predictions: DetectionBox[] = Array.isArray(data?.data)
          ? data.data
          : Array.isArray(data?.detections)
          ? data.detections
          : [];

        if (ok && data?.status === "success" && predictions.length > 0) {
          setUploadDetections(predictions);

          const top = [...predictions].sort((a, b) => b.confidence - a.confidence)[0];
          applyBaseResult(buildAnalysisResultFromDetection(top));

          if (uploadCanvasRef.current) {
            const canvas = uploadCanvasRef.current;
            const imgEl = canvas.parentElement?.querySelector("img");
            canvas.width = imgEl?.naturalWidth || canvas.clientWidth || 800;
            canvas.height = imgEl?.naturalHeight || canvas.clientHeight || 600;
            drawDetections(canvas, predictions, top.food_name);
          }
        } else if (ok && data?.person_detected) {
          alert("Terdeteksi wajah/orang, bukan makanan. Silakan unggah foto hidangan makanan Anda.");
        } else if (ok && data?.status === "success") {
          alert("Makanan tidak terdeteksi. Pastikan objek makanan terlihat jelas atau gunakan pencarian manual.");
        } else {
          alert(data?.message || data?.error || data?.detail || "Gagal memproses deteksi gambar.");
        }
      } catch (err) {
        console.error(err);
        alert("Gagal menghubungi server deteksi.");
      } finally {
        setIsAnalyzing(false);
      }
    },
    [applyBaseResult]
  );

  const analyzeImage = useCallback(async () => {
    if (!selectedFile) return;
    await analyzeFile(selectedFile);
  }, [selectedFile, analyzeFile]);

  const captureCameraSnapshot = useCallback(async () => {
    const snap = camera.captureCameraSnapshot();
    if (!snap) return;

    setSelectedImage(snap.snapshotUrl);
    setFileName("Snapshot Kamera");

    let snapshotFile: File | null = null;
    try {
      snapshotFile = dataUrlToFile(snap.snapshotUrl, "snapshot.jpg");
      setSelectedFile(snapshotFile);
    } catch {
      setSelectedFile(null);
    }

    const topSource = snap.topDetection?.nutrition?.source;
    const hasValidFastNutrition =
      Boolean(snap.topDetection) && topSource !== "unmatched" && topSource !== "unavailable";

    if (snap.topDetection && hasValidFastNutrition) {
      setUploadDetections(snap.detections);
      applyBaseResult(buildAnalysisResultFromDetection(snap.topDetection));
      const currentDets = snap.detections;
      const isMirrored = Boolean(snap.isMirrored);
      setTimeout(() => {
        if (uploadCanvasRef.current) {
          uploadCanvasRef.current.width = snap.width;
          uploadCanvasRef.current.height = snap.height;
          drawDetections(uploadCanvasRef.current, currentDets, snap.topDetection?.food_name || null, isMirrored);
        }
      }, 150);
    } else if (snap.personDetected) {
      alert("Kamera mendeteksi wajah/orang, bukan makanan. Silakan arahkan kamera ke hidangan makanan Anda.");
    } else if (snapshotFile) {
      // Fall back to full image detection so manual shutter still works before live detection settles
      await analyzeFile(snapshotFile);
    } else {
      alert("Gagal membaca tangkapan kamera. Silakan coba lagi.");
    }
  }, [camera, applyBaseResult, analyzeFile]);

  const captureVideoFrame = useCallback(() => {
    const snap = video.captureVideoFrame();
    if (!snap) return;

    if (!snap.topDetection) {
      alert("Tidak ada makanan terdeteksi pada detik video ini. Coba geser ke frame lain.");
      return;
    }

    video.resetVideo();
    setSelectedImage(snap.snapshotUrl);
    setFileName("Frame Video");
    setUploadDetections(snap.detections);
    try {
      setSelectedFile(dataUrlToFile(snap.snapshotUrl, "video-frame.jpg"));
    } catch {
      setSelectedFile(null);
    }

    applyBaseResult(buildAnalysisResultFromDetection(snap.topDetection));
    const currentDets = snap.detections;
    setTimeout(() => {
      if (uploadCanvasRef.current) {
        uploadCanvasRef.current.width = snap.width;
        uploadCanvasRef.current.height = snap.height;
        drawDetections(uploadCanvasRef.current, currentDets, snap.topDetection?.food_name || null, false);
      }
    }, 150);
  }, [video, applyBaseResult]);

  const scanEntireVideo = useCallback(async () => {
    const report = await video.scanEntireVideo();
    if (report && report.summary && report.summary.length > 0) {
      const first = report.summary[0];
      applyBaseResult(
        buildAnalysisResultFromDetection({
          class_id: 0,
          raw_label: first.raw_label,
          food_name: first.food_name,
          confidence: first.max_confidence,
          bbox: [0, 0, 0, 0],
          bbox_normalized: [0, 0, 1, 1],
          nutrition: first.nutrition,
        })
      );
    }
  }, [video, applyBaseResult]);

  const saveToHistory = useCallback(async () => {
    if (!result) return;
    setSaveStatus("saving");
    try {
      const { ok, data } = await apiCreateFoodRecord({
        food_name: result.foodName,
        calories: result.calories,
        protein: result.nutrients.find((n) => n.name === "Protein")?.value || 0,
        carbs: result.nutrients.find((n) => n.name === "Karbohidrat")?.value || 0,
        fat: result.nutrients.find((n) => n.name === "Lemak")?.value || 0,
        fiber: result.nutrients.find((n) => n.name === "Serat")?.value || 0,
        sugar: result.nutrients.find((n) => n.name === "Gula")?.value || 0,
        image_url: selectedImage || undefined,
      });
      if (!ok) {
        alert(data?.error || data?.detail || "Gagal menyimpan makanan ke riwayat.");
      }
      setSaveStatus(ok ? "saved" : "");
    } catch {
      alert("Gagal terhubung ke server saat menyimpan riwayat.");
      setSaveStatus("");
    }
  }, [result, selectedImage]);

  return {
    camera,
    video,
    inputMode,
    switchInputMode,
    cameraPaused,
    openCamera,
    pauseCamera,
    selectedCatalogFood,
    selectCatalogFood,
    portionGrams,
    basePortionGrams,
    updatePortionGrams,
    selectedImage,
    selectedFile,
    fileName,
    isAnalyzing,
    uploadDetections,
    topUploadDetection,
    dragActive,
    setDragActive,
    result,
    saveStatus,
    fileInputRef,
    cameraCaptureInputRef,
    uploadCanvasRef,
    handleFile,
    handleDrop,
    analyzeImage,
    captureCameraSnapshot,
    captureVideoFrame,
    scanEntireVideo,
    saveToHistory,
    resetAll,
  };
}

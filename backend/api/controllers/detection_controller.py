"""Detection controller: image, real-time frame, and video food detection."""

import logging
import math
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework import status

from api.services.detection_service import DetectionService
from api.supabase_auth import IsPatientUser
from api.throttles import (
    DetectFoodRateThrottle,
    DetectFrameRateThrottle,
    DetectVideoRateThrottle,
)

logger = logging.getLogger(__name__)

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB
MAX_VIDEO_BYTES = 25 * 1024 * 1024  # 25 MB
_DETECT_ERROR = {"status": "error", "message": "Terjadi kesalahan saat memproses deteksi."}


def _clamp_int(val, lo: int, hi: int, default: int) -> int:
    if isinstance(val, bool):
        return default
    try:
        parsed = int(val)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(lo, min(hi, parsed))


def _clamp_float(val, lo: float, hi: float, default: float) -> float:
    if isinstance(val, bool):
        return default
    try:
        parsed = float(val)
    except (TypeError, ValueError, OverflowError):
        return default
    if not math.isfinite(parsed):
        return default
    return max(lo, min(hi, parsed))


@api_view(["POST"])
@permission_classes([IsAuthenticated, IsPatientUser])
@throttle_classes([DetectFoodRateThrottle])
def detect_food_api(request):
    """Unggah gambar dan deteksi makanan menggunakan YOLOv8."""
    # Photo uploads default to full AI portion/nutrition mode unless caller explicitly asks ?fast=1
    fast_mode = request.query_params.get("fast", "0").lower() in ("1", "true", "yes")

    if "image" not in request.FILES:
        return Response(
            {"status": "error", "message": "Tidak ada gambar yang diunggah"},
            status=status.HTTP_400_BAD_REQUEST,
        )

    image_input = request.FILES["image"]
    if image_input.size > MAX_IMAGE_BYTES:
        return Response(
            {"status": "error", "message": "Ukuran gambar maksimal 10MB"},
            status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
        )

    try:
        conf_threshold = _clamp_float(request.data.get("conf", 0.35), 0.05, 0.95, 0.35)
        frame_result = DetectionService.detect_frame(
            image_input,
            imgsz=416,
            conf_threshold=conf_threshold,
            fast_mode=fast_mode,
        )
        predictions = frame_result.get("detections", [])
        person_detected = bool(frame_result.get("person_detected", False))
        if predictions:
            message = "Deteksi berhasil"
        elif person_detected:
            message = "Terdeteksi wajah/orang, bukan makanan. Silakan unggah foto hidangan makanan Anda."
        else:
            message = "Makanan tidak terdeteksi. Pastikan objek makanan terlihat jelas atau gunakan pencarian manual."
        return Response(
            {
                "status": "success",
                "message": message,
                "data": predictions,
                "detections": predictions,
                "person_detected": person_detected,
            },
            status=status.HTTP_200_OK,
        )
    except ValueError as e:
        return Response({"status": "error", "message": str(e)}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("Detection API error")
        return Response(_DETECT_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([IsAuthenticated, IsPatientUser])
@throttle_classes([DetectFrameRateThrottle])
def detect_frame_api(request):
    """Endpoint ultra low-latency untuk frame tunggal dari video atau kamera streaming."""
    try:
        image_input = None
        if "image" in request.FILES or "frame" in request.FILES:
            upload = request.FILES.get("image") or request.FILES.get("frame")
            if upload.size > MAX_IMAGE_BYTES:
                return Response(
                    {"status": "error", "message": "Ukuran frame maksimal 10MB"},
                    status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                )
            image_input = upload
            conf_threshold = _clamp_float(request.data.get("conf", 0.35), 0.05, 0.95, 0.35)
            imgsz = _clamp_int(request.data.get("imgsz", 384), 160, 640, 384)
        else:
            if not isinstance(request.data, dict):
                return Response(
                    {"status": "error", "message": "Payload JSON tidak valid."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            body = request.data
            image_input = body.get("frame") or body.get("image")
            if image_input is not None and not isinstance(image_input, str):
                return Response(
                    {"status": "error", "message": "Frame gambar harus berupa string base64."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if isinstance(image_input, str) and len(image_input) > int(MAX_IMAGE_BYTES * 1.4):
                return Response(
                    {"status": "error", "message": "Payload frame terlalu besar"},
                    status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                )
            conf_threshold = _clamp_float(body.get("conf", 0.35), 0.05, 0.95, 0.35)
            imgsz = _clamp_int(body.get("imgsz", 384), 160, 640, 384)

        if not image_input:
            return Response(
                {"status": "error", "message": "Frame gambar tidak ditemukan"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # High-frequency frame endpoint (180/min) always stays in fast mode; full AI belongs on /api/detect-food/ (30/min)
        result = DetectionService.detect_frame(
            image_input,
            imgsz=imgsz,
            conf_threshold=conf_threshold,
            fast_mode=True,
        )
        return Response(result, status=status.HTTP_200_OK)
    except ValueError as e:
        return Response({"status": "error", "message": str(e)}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("detect_frame_api error")
        return Response(_DETECT_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([IsAuthenticated, IsPatientUser])
@throttle_classes([DetectVideoRateThrottle])
def detect_video_api(request):
    """Unggah file video (.mp4, .webm, .mov) untuk analisis deteksi makanan berbasis sampling."""
    if "video" not in request.FILES:
        return Response(
            {"status": "error", "message": "Tidak ada file video yang diunggah"},
            status=status.HTTP_400_BAD_REQUEST,
        )

    video_file = request.FILES["video"]
    if video_file.size > MAX_VIDEO_BYTES:
        return Response(
            {"status": "error", "message": "Ukuran video maksimal 25MB"},
            status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
        )

    try:
        sample_fps = _clamp_float(request.data.get("sample_fps", 2.0), 0.5, 3.0, 2.0)
        conf_threshold = _clamp_float(request.data.get("conf", 0.35), 0.05, 0.95, 0.35)
        imgsz = _clamp_int(request.data.get("imgsz", 384), 160, 640, 384)

        result = DetectionService.process_video(
            video_file,
            sample_fps=sample_fps,
            conf_threshold=conf_threshold,
            imgsz=imgsz,
            max_duration_sec=60.0,
        )
        return Response(result, status=status.HTTP_200_OK)
    except ValueError as e:
        return Response({"status": "error", "message": str(e)}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("detect_video_api error")
        return Response(_DETECT_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

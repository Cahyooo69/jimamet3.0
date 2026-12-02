"""
RAG Controller: status telemetry, hybrid retrieval search, and vector index synchronization.
"""

import logging
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework import status

from api.services.rag_service import RAGService
from api.throttles import RagSearchRateThrottle, RagSyncRateThrottle

logger = logging.getLogger(__name__)

_ALLOWED_DOC_TYPES = {"food_nutrition", "clinical_guideline"}
_SERVER_ERROR = {"error": "Terjadi kesalahan pada server."}


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def rag_status_api(request):
    """Return RAG corpus & vector store status."""
    try:
        return Response(RAGService.get_status(), status=status.HTTP_200_OK)
    except Exception:
        logger.exception("rag_status_api error")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["GET"])
@permission_classes([IsAuthenticated])
@throttle_classes([RagSearchRateThrottle])
def rag_search_api(request):
    """
    Hybrid RAG search endpoint.
    Query params:
    - q (required): search query string (1..300 chars)
    - k (optional): number of results (1..20, default 5)
    - type (optional): 'food_nutrition' or 'clinical_guideline'
    """
    query = (request.query_params.get("q") or "").strip()
    if not query:
        return Response(
            {"error": "Query parameter 'q' wajib diisi."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    if len(query) > 300:
        return Response(
            {"error": "Query parameter 'q' maksimal 300 karakter."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    doc_type = (request.query_params.get("type") or "").strip() or None
    if doc_type and doc_type not in _ALLOWED_DOC_TYPES:
        return Response(
            {"error": "Parameter 'type' harus berupa 'food_nutrition' atau 'clinical_guideline'."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    try:
        top_k = int(request.query_params.get("k", 5))
        top_k = max(1, min(20, top_k))
    except ValueError:
        return Response(
            {"error": "Parameter 'k' harus berupa angka bulat."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    try:
        results = RAGService.search(query=query, top_k=top_k, doc_type=doc_type)
        return Response(
            {
                "query": query,
                "count": len(results),
                "results": results,
            },
            status=status.HTTP_200_OK,
        )
    except Exception:
        logger.exception("rag_search_api error")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@throttle_classes([RagSyncRateThrottle])
def rag_sync_api(request):
    """Synchronize corpus embeddings into local cache & Supabase pgvector (nutritionist only)."""
    if getattr(request.user, "role", "user") != "nutritionist":
        return Response(
            {"error": "Hanya ahli gizi yang berwenang menyinkronkan indeks RAG."},
            status=status.HTTP_403_FORBIDDEN,
        )
    if request.data and not isinstance(request.data, dict):
        return Response({"error": "Payload JSON tidak valid."}, status=status.HTTP_400_BAD_REQUEST)
    try:
        force = bool(request.data.get("force_reembed", False)) if isinstance(request.data, dict) else False
        summary = dict(RAGService.sync_to_pgvector(force_reembed=force))
        if summary.get("pgvector_error"):
            summary["pgvector_error"] = "Sinkronisasi pgvector gagal; indeks lokal tetap aktif."
        return Response(summary, status=status.HTTP_200_OK)
    except RuntimeError:
        logger.warning("rag_sync_api upstream runtime failure", exc_info=True)
        return Response(
            {"error": "Sinkronisasi indeks RAG gagal. Periksa konfigurasi layanan embedding."},
            status=status.HTTP_502_BAD_GATEWAY,
        )
    except Exception:
        logger.exception("rag_sync_api error")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

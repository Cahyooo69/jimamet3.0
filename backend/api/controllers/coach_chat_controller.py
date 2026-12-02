"""
Coach chat controller: chat consultation (live chat between user & nutritionist).
Thin HTTP layer — delegates to CoachChatService.
"""

import logging
import uuid

from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework import status

from api.services import CoachChatService
from api.throttles import ConsultationChatRateThrottle

logger = logging.getLogger(__name__)
_SERVER_ERROR = {"error": "Terjadi kesalahan pada server."}


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def list_chat(request, consultation_id):
    """Get chat messages for a consultation session."""
    try:
        rows = CoachChatService.list_chat(str(consultation_id), request.user)
        return Response(rows)
    except PermissionError as e:
        return Response({"error": str(e)}, status=status.HTTP_403_FORBIDDEN)
    except ValueError as e:
        return Response({"error": str(e)}, status=status.HTTP_404_NOT_FOUND)
    except Exception:
        logger.exception("list_chat failed")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@throttle_classes([ConsultationChatRateThrottle])
def send_chat(request, consultation_id):
    """Send a chat message. Sender is derived from authenticated user role."""
    if not isinstance(request.data, dict):
        return Response({"error": "Payload JSON tidak valid."}, status=status.HTTP_400_BAD_REQUEST)
    try:
        result = CoachChatService.send_chat(
            str(consultation_id),
            request.user,
            request.data.get("message", ""),
        )
        return Response(result, status=status.HTTP_201_CREATED)
    except PermissionError as e:
        return Response({"error": str(e)}, status=status.HTTP_403_FORBIDDEN)
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            return Response({"error": error_msg}, status=status.HTTP_404_NOT_FOUND)
        return Response({"error": error_msg}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("send_chat failed")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@throttle_classes([ConsultationChatRateThrottle])
def mark_chat_status(request, consultation_id):
    """Mark counterparty messages as delivered or read."""
    if not isinstance(request.data, dict):
        return Response({"error": "Payload JSON tidak valid."}, status=status.HTTP_400_BAD_REQUEST)
    try:
        new_status = str(request.data.get("status", "read")).strip()
        raw_message_ids = request.data.get("message_ids")
        message_ids = None
        if raw_message_ids is not None:
            if not isinstance(raw_message_ids, list):
                return Response({"error": "message_ids harus berupa daftar UUID."}, status=status.HTTP_400_BAD_REQUEST)
            if len(raw_message_ids) > 200:
                return Response({"error": "message_ids maksimal 200 item."}, status=status.HTTP_400_BAD_REQUEST)
            validated_ids: list[str] = []
            for raw_id in raw_message_ids:
                if not isinstance(raw_id, str):
                    return Response({"error": "Setiap item message_ids harus berupa UUID valid."}, status=status.HTTP_400_BAD_REQUEST)
                try:
                    validated_ids.append(str(uuid.UUID(raw_id.strip())))
                except ValueError:
                    return Response({"error": "Setiap item message_ids harus berupa UUID valid."}, status=status.HTTP_400_BAD_REQUEST)
            message_ids = validated_ids or None
        result = CoachChatService.mark_chat_status(
            str(consultation_id),
            request.user,
            new_status,
            message_ids=message_ids,
        )
        return Response(result)
    except PermissionError as e:
        return Response({"error": str(e)}, status=status.HTTP_403_FORBIDDEN)
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            return Response({"error": error_msg}, status=status.HTTP_404_NOT_FOUND)
        return Response({"error": error_msg}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("mark_chat_status failed")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["PATCH"])
@permission_classes([IsAuthenticated])
@throttle_classes([ConsultationChatRateThrottle])
def edit_chat(request, chat_id):
    """Edit own chat message within the 15-minute window."""
    if not isinstance(request.data, dict):
        return Response({"error": "Payload JSON tidak valid."}, status=status.HTTP_400_BAD_REQUEST)
    try:
        result = CoachChatService.edit_chat(
            str(chat_id),
            request.user,
            request.data.get("message", ""),
        )
        return Response(result)
    except PermissionError as e:
        return Response({"error": str(e)}, status=status.HTTP_403_FORBIDDEN)
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            return Response({"error": error_msg}, status=status.HTTP_404_NOT_FOUND)
        return Response({"error": error_msg}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("edit_chat failed")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)


@api_view(["DELETE"])
@permission_classes([IsAuthenticated])
def delete_chat(request, chat_id):
    """Delete own chat message in an active consultation."""
    try:
        CoachChatService.delete_chat(str(chat_id), request.user)
        return Response({"message": "Chat deleted successfully."})
    except PermissionError as e:
        return Response({"error": str(e)}, status=status.HTTP_403_FORBIDDEN)
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            return Response({"error": error_msg}, status=status.HTTP_404_NOT_FOUND)
        return Response({"error": error_msg}, status=status.HTTP_400_BAD_REQUEST)
    except Exception:
        logger.exception("delete_chat failed")
        return Response(_SERVER_ERROR, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

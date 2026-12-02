"""
Business logic for chat konsultasi (live chat between user & ahli gizi).
"""

from datetime import datetime, timezone
import logging

from api.models import ConsultationMessageModel, ConsultationModel

logger = logging.getLogger(__name__)
MAX_CHAT_LENGTH = 4000


def broadcast_consultation_event(consultation_id: str, payload: dict) -> None:
    """Broadcast a real-time consultation room event via Django Channels."""
    try:
        from asgiref.sync import async_to_sync
        from channels.layers import get_channel_layer

        channel_layer = get_channel_layer()
        if channel_layer:
            async_to_sync(channel_layer.group_send)(
                f"consultation_{consultation_id}",
                payload,
            )
    except Exception:
        logger.warning(
            "Failed to broadcast consultation event (%s) via channel layer",
            payload.get("type"),
            exc_info=True,
        )


class CoachChatService:
    """Chat consultation business logic."""

    VALID_DELIVERY_STATUSES = {"delivered", "read"}
    EDIT_WINDOW_SECONDS = 15 * 60

    @staticmethod
    def _parse_iso_datetime(iso_str: str) -> datetime | None:
        if not iso_str:
            return None
        try:
            normalized = str(iso_str).replace("Z", "+00:00")
            dt = datetime.fromisoformat(normalized)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt
        except ValueError:
            return None

    @staticmethod
    def _assert_consultation_access(consultation_id, user) -> dict:
        k = ConsultationModel.find_by_id(consultation_id)
        if not k:
            raise ValueError("Consultation not found.")
        if getattr(user, "role", "") == "nutritionist":
            from api.services.consultation_service import is_consultation_owned_by_other

            if is_consultation_owned_by_other(k, user):
                existing_handler = (k.get("handled_by") or "").strip()
                raise PermissionError(
                    f"Konsultasi ini sedang ditangani oleh {existing_handler or 'Ahli Gizi lain'}."
                )
        elif str(k.get("user_id")) != str(user.id):
            raise PermissionError("Anda tidak memiliki akses ke ruang konsultasi ini.")
        return k

    @staticmethod
    def _assert_handler_ownership(consultation: dict, user) -> None:
        if getattr(user, "role", "") != "nutritionist":
            return
        from api.services.consultation_service import is_consultation_owned_by_other

        existing_handler = (consultation.get("handled_by") or "").strip()
        existing_id = str(consultation.get("handled_by_id") or "").strip()
        if not existing_handler and not existing_id:
            raise PermissionError("Ambil alih konsultasi terlebih dahulu sebelum mengirim atau mengubah pesan.")
        if is_consultation_owned_by_other(consultation, user):
            raise PermissionError(f"Konsultasi ini sedang ditangani oleh {existing_handler or 'Ahli Gizi lain'}.")

    @classmethod
    def list_chat(cls, consultation_id, user) -> list:
        """List all chat messages for a consultation session."""
        cls._assert_consultation_access(consultation_id, user)
        rows = ConsultationMessageModel.find_by_consultation(consultation_id)
        return [{**row, "status": row.get("status") or "sent"} for row in rows]

    @classmethod
    def send_chat(cls, consultation_id, user, message: str) -> dict:
        """
        Send a chat message. Sender is derived from authenticated user role.

        Raises ValueError on validation failure, PermissionError if unauthorized.
        """
        if message is not None and not isinstance(message, str):
            raise ValueError("Pesan harus berupa teks.")
        message = (message or "").strip()
        if not message:
            raise ValueError("Message cannot be empty.")
        if len(message) > MAX_CHAT_LENGTH:
            raise ValueError(f"Pesan terlalu panjang (maks {MAX_CHAT_LENGTH} karakter).")

        k = cls._assert_consultation_access(consultation_id, user)
        if k.get("status") in ("completed", "cancelled"):
            raise ValueError("Konsultasi ini sudah selesai atau dibatalkan.")
        cls._assert_handler_ownership(k, user)
        sender = "nutritionist" if getattr(user, "role", "") == "nutritionist" else "user"

        result = ConsultationMessageModel.create(
            {
                "consultation_id": consultation_id,
                "sender": sender,
                "message": message,
                "status": "sent",
            }
        )
        if isinstance(result, dict):
            result.setdefault("status", "sent")

        broadcast_consultation_event(
            str(consultation_id),
            {
                "type": "chat_message",
                "id": result.get("id", ""),
                "message": message,
                "sender": sender,
                "sent_at": result.get("sent_at", ""),
                "status": result.get("status", "sent"),
                "handled_by": (k.get("handled_by") or "").strip(),
                "handled_by_id": str(k.get("handled_by_id") or "").strip(),
            },
        )

        return result

    @classmethod
    def mark_chat_status(
        cls,
        consultation_id,
        user,
        new_status: str,
        message_ids: list[str] | None = None,
    ) -> dict:
        """Mark messages from the counterparty as 'delivered' or 'read' and broadcast update."""
        if new_status not in cls.VALID_DELIVERY_STATUSES:
            raise ValueError("Status must be delivered or read.")

        k = cls._assert_consultation_access(consultation_id, user)
        reader_role = "nutritionist" if getattr(user, "role", "") == "nutritionist" else "user"
        target_sender = "nutritionist" if reader_role == "user" else "user"
        updated = ConsultationMessageModel.mark_status(
            str(consultation_id),
            target_sender,
            new_status,
            message_ids=message_ids,
        )
        updated_ids = [str(row.get("id")) for row in updated if isinstance(row, dict) and row.get("id")]
        if updated_ids:
            broadcast_consultation_event(
                str(consultation_id),
                {
                    "type": "message_status",
                    "status": new_status,
                    "actor": reader_role,
                    "target_sender": target_sender,
                    "message_ids": updated_ids,
                    "handled_by": (k.get("handled_by") or "").strip(),
                    "handled_by_id": str(k.get("handled_by_id") or "").strip(),
                },
            )
        return {"updated": len(updated), "status": new_status}

    @classmethod
    def edit_chat(cls, message_id: str, user, new_message: str) -> dict:
        """
        Edit own chat message within 15 minutes of sending and notify live listeners.

        Raises PermissionError if unauthorized, ValueError on validation/expiry.
        """
        if new_message is not None and not isinstance(new_message, str):
            raise ValueError("Pesan harus berupa teks.")
        cleaned = (new_message or "").strip()
        if not cleaned:
            raise ValueError("Message cannot be empty.")
        if len(cleaned) > MAX_CHAT_LENGTH:
            raise ValueError(f"Pesan terlalu panjang (maks {MAX_CHAT_LENGTH} karakter).")

        msg = ConsultationMessageModel.find_by_id(message_id)
        if not msg:
            raise ValueError("Chat message not found.")

        k = cls._assert_consultation_access(msg["consultation_id"], user)
        if k.get("status") in ("completed", "cancelled"):
            raise ValueError("Konsultasi sudah selesai atau dibatalkan; pesan tidak dapat diedit.")
        cls._assert_handler_ownership(k, user)

        editor_role = "nutritionist" if getattr(user, "role", "") == "nutritionist" else "user"
        if msg.get("sender") != editor_role:
            raise PermissionError("Anda hanya dapat mengedit pesan Anda sendiri.")

        sent_dt = cls._parse_iso_datetime(msg.get("sent_at", ""))
        if sent_dt is not None:
            elapsed = (datetime.now(timezone.utc) - sent_dt).total_seconds()
            if elapsed > cls.EDIT_WINDOW_SECONDS:
                raise ValueError("Pesan hanya dapat diedit dalam 15 menit setelah dikirim.")

        edited_at = datetime.now(timezone.utc).isoformat()
        updated = ConsultationMessageModel.update_message(message_id, cleaned, edited_at)
        if isinstance(updated, dict):
            updated.setdefault("status", msg.get("status") or "sent")
            updated.setdefault("edited_at", edited_at)

        broadcast_consultation_event(
            str(msg["consultation_id"]),
            {
                "type": "chat_edited",
                "id": str(message_id),
                "message": cleaned,
                "edited_at": (updated.get("edited_at") if isinstance(updated, dict) else None) or edited_at,
                "sender": editor_role,
                "handled_by": (k.get("handled_by") or "").strip(),
                "handled_by_id": str(k.get("handled_by_id") or "").strip(),
            },
        )
        return updated

    @classmethod
    def delete_chat(cls, message_id, user) -> bool:
        """Delete own chat message while consultation is still open and notify live listeners."""
        msg = ConsultationMessageModel.find_by_id(message_id)
        if not msg:
            raise ValueError("Chat message not found.")
        k = cls._assert_consultation_access(msg["consultation_id"], user)
        if k.get("status") in ("completed", "cancelled"):
            raise ValueError("Konsultasi sudah selesai atau dibatalkan; pesan tidak dapat dihapus.")
        cls._assert_handler_ownership(k, user)
        expected_sender = "nutritionist" if getattr(user, "role", "") == "nutritionist" else "user"
        if msg.get("sender") != expected_sender:
            raise PermissionError("Anda hanya dapat menghapus pesan Anda sendiri.")

        deleted = ConsultationMessageModel.delete(message_id)
        if deleted:
            broadcast_consultation_event(
                str(msg["consultation_id"]),
                {
                    "type": "chat_deleted",
                    "id": str(message_id),
                    "handled_by": (k.get("handled_by") or "").strip(),
                    "handled_by_id": str(k.get("handled_by_id") or "").strip(),
                },
            )
        return deleted

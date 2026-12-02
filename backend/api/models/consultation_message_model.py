"""Data access layer for the 'consultation_messages' table."""

from datetime import datetime, timezone
import logging
import re

from api.supabase_client import supabase

logger = logging.getLogger(__name__)
_SAFE_MSG_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class ConsultationMessageModel:
    """Data access for the 'consultation_messages' Supabase table."""

    TABLE = "consultation_messages"

    @classmethod
    def find_by_consultation(cls, consultation_id, limit: int = 200) -> list:
        """Find the latest chat messages for a consultation session in chronological order."""
        # Query newest rows first so long consultations never drop recent messages
        rows = supabase.select(
            cls.TABLE,
            {
                "consultation_id": f"eq.{consultation_id}",
                "order": "sent_at.desc",
                "limit": str(limit),
            },
        )
        return list(reversed(rows))

    @classmethod
    def find_by_id(cls, message_id) -> dict | None:
        """Find a single chat message by id."""
        rows = supabase.select(cls.TABLE, {"id": f"eq.{message_id}"})
        return rows[0] if rows else None

    @classmethod
    def update_message(cls, message_id, message: str, edited_at: str) -> dict:
        """Update message text and edited_at timestamp, falling back if column not migrated."""
        try:
            updated = supabase.update(
                cls.TABLE,
                {"id": message_id},
                {"message": message, "edited_at": edited_at},
            )
            if isinstance(updated, dict):
                updated.setdefault("edited_at", edited_at)
            return updated
        except RuntimeError as exc:
            if "edited_at" in str(exc).lower():
                logger.warning(
                    "Column 'edited_at' not found on consultation_messages; updating message only. "
                    "Run backend/sql/consultation_message_edit_migration.sql on Supabase."
                )
                updated = supabase.update(
                    cls.TABLE,
                    {"id": message_id},
                    {"message": message},
                )
                if isinstance(updated, dict):
                    updated["edited_at"] = edited_at
                return updated
            raise

    @classmethod
    def create(cls, data: dict) -> dict:
        """Insert a new chat message, falling back if 'status' column is not migrated yet."""
        payload = {**data, "status": data.get("status", "sent")}
        try:
            return supabase.insert(cls.TABLE, payload)
        except RuntimeError as exc:
            if "status" in str(exc).lower():
                logger.warning(
                    "Column 'status' not found on consultation_messages; inserting without status. "
                    "Run backend/sql/consultation_message_status_migration.sql on Supabase."
                )
                fallback_payload = {k: v for k, v in payload.items() if k != "status"}
                created = supabase.insert(cls.TABLE, fallback_payload)
                if isinstance(created, dict):
                    created.setdefault("status", payload["status"])
                return created
            raise

    @classmethod
    def mark_status(
        cls,
        consultation_id: str,
        sender: str,
        new_status: str,
        message_ids: list[str] | None = None,
    ) -> list:
        """
        Upgrade message status ('delivered' or 'read') for messages from `sender`.
        Never downgrades 'read' back to 'delivered'.
        """
        params = {
            "consultation_id": f"eq.{consultation_id}",
            "sender": f"eq.{sender}",
        }
        if new_status == "delivered":
            params["status"] = "eq.sent"
        else:
            params["status"] = "in.(pending,sent,delivered)"

        if message_ids:
            cleaned_ids = []
            for mid in message_ids[:200]:
                candidate = str(mid).strip()
                if not _SAFE_MSG_ID_RE.fullmatch(candidate):
                    raise ValueError("Invalid message_id format.")
                cleaned_ids.append(candidate)
            if cleaned_ids:
                params["id"] = f"in.({','.join(cleaned_ids)})"

        patch_data: dict = {"status": new_status}
        if new_status == "read":
            patch_data["read_at"] = datetime.now(timezone.utc).isoformat()

        try:
            return supabase.update_many(cls.TABLE, params, patch_data)
        except RuntimeError as exc:
            err_lower = str(exc).lower()
            if "status" in err_lower or "read_at" in err_lower:
                logger.warning(
                    "Status columns missing on consultation_messages; skipping mark_status. "
                    "Run backend/sql/consultation_message_status_migration.sql on Supabase."
                )
                return []
            raise

    @classmethod
    def delete(cls, message_id) -> bool:
        """Delete a chat message by id."""
        return supabase.delete(cls.TABLE, {"id": message_id})

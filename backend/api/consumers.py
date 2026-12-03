"""
WebSocket consumer for real-time consultation chat and low-latency food detection.
Uses Django Channels with channel-layer session revocation and concurrency bounds.
"""

import asyncio
import json
import logging
import math
import time
from asgiref.sync import sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from api import cache as app_cache
from api.models import ConsultationModel
from api.services.detection_service import DetectionService
from api.supabase_auth import authenticate_ws_query
from api.supabase_client import supabase

logger = logging.getLogger(__name__)


def _nutritionist_can_access_ws(consultation: dict, nutritionist_id: str) -> bool:
    """Allow unclaimed consultations or those owned by this nutritionist (UUID first, legacy name fallback)."""
    existing_id = str(consultation.get("handled_by_id") or "").strip()
    if existing_id:
        return existing_id == str(nutritionist_id).strip()
    existing_handler = (consultation.get("handled_by") or "").strip()
    if not existing_handler:
        return True
    rows = supabase.select("nutritionists", {"id": f"eq.{nutritionist_id}", "select": "full_name,username"})
    if not rows:
        return False
    doc = rows[0]
    doctor_name = (doc.get("full_name") or doc.get("username") or "").strip()
    return doctor_name == existing_handler


def _is_session_revoked(session_digest: str) -> bool:
    if not session_digest:
        return False
    return bool(app_cache.revocation_get(app_cache.key_revoked_session_digest(session_digest)))


class _SessionRevocationMixin:
    """Bind a WebSocket connection to its issuing HTTP session so logout closes it immediately."""

    async def _bind_session_group(self) -> bool:
        self.session_group_name = None
        self.session_digest = (self.ws_user or {}).get("session_digest", "")
        if not self.session_digest or not self.channel_layer:
            return True
        group_name = f"ws_session_{self.session_digest}"
        await self.channel_layer.group_add(group_name, self.channel_name)
        self.session_group_name = group_name
        # Re-check revocation after joining the group to close the connect/logout race
        if await sync_to_async(_is_session_revoked)(self.session_digest):
            await self._discard_session_group()
            return False
        return True

    async def _discard_session_group(self):
        group_name = getattr(self, "session_group_name", None)
        if group_name and self.channel_layer:
            self.session_group_name = None
            await self.channel_layer.group_discard(group_name, self.channel_name)

    async def _check_session_active(self) -> bool:
        if getattr(self, "_evicted", False):
            return False
        digest = getattr(self, "session_digest", "")
        if digest and await sync_to_async(_is_session_revoked)(digest):
            await self._force_close(code=4401)
            return False
        return True

    async def _force_close(self, code: int):
        if getattr(self, "_evicted", False):
            return
        self._evicted = True
        room = getattr(self, "room_group_name", None)
        if room and self.channel_layer:
            self.room_group_name = None
            await self.channel_layer.group_discard(room, self.channel_name)
        await self._discard_session_group()
        await self.close(code=code)

    async def session_revoked(self, event):
        await self._force_close(code=4401)


class ConsultationChatConsumer(_SessionRevocationMixin, AsyncWebsocketConsumer):
    """
    Authenticated WebSocket consumer for consultation chat rooms.
    URL: ws://localhost:8000/ws/consultation/<consultation_id>/?ws_token=<ticket>
    """

    async def connect(self):
        self.room_group_name = None
        self.session_group_name = None
        self.session_digest = ""
        self._evicted = False
        self.ws_user = None
        self.consultation_id = self.scope["url_route"]["kwargs"]["consultation_id"]
        self.ws_user = await sync_to_async(authenticate_ws_query)(self.scope.get("query_string", b""))
        if not self.ws_user:
            await self.close(code=4401)
            return

        if not await self._bind_session_group():
            await self.close(code=4401)
            return

        try:
            if not self.channel_layer:
                await self._discard_session_group()
                await self.close(code=1011)
                return

            consultation = await sync_to_async(ConsultationModel.find_by_id)(self.consultation_id)
            if not consultation:
                await self._discard_session_group()
                await self.close(code=4403)
                return

            if self.ws_user["role"] == "nutritionist":
                allowed = await sync_to_async(_nutritionist_can_access_ws)(consultation, self.ws_user["id"])
                if not allowed:
                    await self._discard_session_group()
                    await self.close(code=4403)
                    return
            elif str(consultation.get("user_id")) != str(self.ws_user["id"]):
                await self._discard_session_group()
                await self.close(code=4403)
                return

            room = f"consultation_{self.consultation_id}"
            await self.channel_layer.group_add(room, self.channel_name)
            self.room_group_name = room
            await self.accept()
            logger.info("WebSocket connected: %s", self.room_group_name)
        except BaseException:
            if self.room_group_name and self.channel_layer:
                room = self.room_group_name
                self.room_group_name = None
                await self.channel_layer.group_discard(room, self.channel_name)
            await self._discard_session_group()
            raise

    async def disconnect(self, close_code):
        if self.room_group_name and self.channel_layer:
            room = self.room_group_name
            self.room_group_name = None
            await self.channel_layer.group_discard(room, self.channel_name)
            logger.info("WebSocket disconnected: %s", room)
        await self._discard_session_group()

    async def _evict_if_not_owner(self, handled_by_id: str, handled_by: str) -> bool:
        if self._evicted:
            return True
        if not self.ws_user or self.ws_user.get("role") != "nutritionist":
            return False
        owner_id = str(handled_by_id or "").strip()
        if owner_id:
            if owner_id != str(self.ws_user["id"]).strip():
                await self._force_close(code=4403)
                return True
            return False
        owner_name = str(handled_by or "").strip()
        if owner_name:
            allowed = await sync_to_async(_nutritionist_can_access_ws)(
                {"handled_by": owner_name, "handled_by_id": ""},
                self.ws_user["id"],
            )
            if not allowed:
                await self._force_close(code=4403)
                return True
        return False

    async def receive(self, text_data=None, bytes_data=None):
        """Accept heartbeat pings only; chat writes go through REST so they persist and validate."""
        if not await self._check_session_active():
            return
        if bytes_data is not None or text_data is None:
            await self.send(text_data=json.dumps({"type": "error", "error": "Format frame biner tidak didukung."}))
            return
        if not text_data or len(text_data) > 16384:
            await self.send(text_data=json.dumps({"type": "error", "error": "Payload terlalu besar."}))
            return
        try:
            data = json.loads(text_data)
        except (json.JSONDecodeError, ValueError):
            await self.send(text_data=json.dumps({"type": "error", "error": "Format pesan tidak valid."}))
            return
        if not isinstance(data, dict):
            return
        if data.get("type") == "ping":
            await self.send(text_data=json.dumps({"type": "pong", "ts": data.get("ts")}))
            return
        await self.send(text_data=json.dumps({
            "type": "error",
            "error": "Gunakan endpoint REST untuk mengirim pesan konsultasi.",
        }))

    async def handler_claimed(self, event):
        """Evict pre-connected non-owning nutritionists immediately when another nutritionist claims the room."""
        await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", ""))

    async def consultation_deleted(self, event):
        """Close all listeners when the consultation is deleted."""
        await self._force_close(code=4404)

    async def chat_message(self, event):
        """Receive message from room group and send to WebSocket client."""
        if not await self._check_session_active():
            return
        if await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", "")):
            return
        await self.send(text_data=json.dumps({
            "type": "chat_message",
            "id": event.get("id", ""),
            "message": event["message"],
            "sender": event["sender"],
            "sent_at": event["sent_at"],
            "status": event.get("status", "sent"),
        }))

    async def chat_edited(self, event):
        """Notify connected clients when a chat message is edited."""
        if not await self._check_session_active():
            return
        if await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", "")):
            return
        await self.send(text_data=json.dumps({
            "type": "chat_edited",
            "id": event.get("id", ""),
            "message": event.get("message", ""),
            "edited_at": event.get("edited_at", ""),
            "sender": event.get("sender", ""),
        }))

    async def message_status(self, event):
        """Notify connected clients when messages are marked delivered/read."""
        if not await self._check_session_active():
            return
        if await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", "")):
            return
        await self.send(text_data=json.dumps({
            "type": "message_status",
            "status": event.get("status", "read"),
            "actor": event.get("actor", ""),
            "target_sender": event.get("target_sender", ""),
            "message_ids": event.get("message_ids", []),
        }))

    async def chat_deleted(self, event):
        """Notify connected clients when a chat message is deleted."""
        if not await self._check_session_active():
            return
        if await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", "")):
            return
        await self.send(text_data=json.dumps({
            "type": "chat_deleted",
            "id": event.get("id", ""),
        }))

    async def consultation_updated(self, event):
        """Notify connected clients when consultation status, handler, or notes change."""
        if not await self._check_session_active():
            return
        if await self._evict_if_not_owner(event.get("handled_by_id", ""), event.get("handled_by", "")):
            return
        await self.send(text_data=json.dumps({
            "type": "consultation_updated",
            "status": event.get("status", ""),
            "handled_by": event.get("handled_by", ""),
            "nutritionist_notes": event.get("nutritionist_notes", ""),
        }))


class DetectionStreamConsumer(_SessionRevocationMixin, AsyncWebsocketConsumer):
    """
    Ultra-low latency WebSocket stream consumer for real-time food detection
    from live camera feeds.

    Accepts JSON text: {"frame": "<base64>", "ts": 123456789, "conf": 0.35, "imgsz": 480}
    """

    MAX_SOCKETS_PER_USER = 2
    MAX_TOTAL_SOCKETS = 12
    MAX_CONCURRENT_INFERENCES = 2
    MIN_FRAME_INTERVAL_SEC = 0.25
    MAX_WS_FRAME_TEXT_BYTES = 2 * 1024 * 1024
    WS_MAX_FRAME_PIXELS = 2_073_600  # 1920x1080 (~6 MB RGB max)

    _active_sockets_by_user: dict[str, int] = {}
    _total_active_sockets: int = 0
    _in_flight_global: int = 0
    _last_frame_ts_by_user: dict[str, float] = {}

    @classmethod
    def reset_runtime_limits(cls) -> None:
        """Reset in-process connection and inference counters (for isolated tests)."""
        cls._active_sockets_by_user.clear()
        cls._total_active_sockets = 0
        cls._in_flight_global = 0
        cls._last_frame_ts_by_user.clear()

    def _release_socket_slot(self) -> None:
        if not getattr(self, "_counted_socket", False):
            return
        self._counted_socket = False
        cls = type(self)
        cls._total_active_sockets = max(0, cls._total_active_sockets - 1)
        uid = str((self.ws_user or {}).get("id") or "")
        if uid:
            remaining = cls._active_sockets_by_user.get(uid, 0) - 1
            if remaining <= 0:
                cls._active_sockets_by_user.pop(uid, None)
                cls._last_frame_ts_by_user.pop(uid, None)
            else:
                cls._active_sockets_by_user[uid] = remaining

    async def __call__(self, scope, receive, send):
        try:
            return await super().__call__(scope, receive, send)
        finally:
            self._release_socket_slot()

    async def _force_close(self, code: int):
        self._release_socket_slot()
        await super()._force_close(code=code)

    async def connect(self):
        self._in_flight = False
        self._counted_socket = False
        self._evicted = False
        self.session_group_name = None
        self.session_digest = ""
        self.ws_user = await sync_to_async(authenticate_ws_query)(self.scope.get("query_string", b""))
        if not self.ws_user:
            await self.close(code=4401)
            return
        if self.ws_user["role"] == "nutritionist":
            await self.close(code=4403)
            return
        if not await self._bind_session_group():
            await self.close(code=4401)
            return

        try:
            cls = type(self)
            uid = str(self.ws_user["id"])
            user_count = cls._active_sockets_by_user.get(uid, 0)
            if cls._total_active_sockets >= cls.MAX_TOTAL_SOCKETS or user_count >= cls.MAX_SOCKETS_PER_USER:
                await self._discard_session_group()
                await self.close(code=4429)
                return

            cls._total_active_sockets += 1
            cls._active_sockets_by_user[uid] = user_count + 1
            self._counted_socket = True
            await self.accept()
            logger.info("DetectionStreamConsumer connected")
        except BaseException:
            self._release_socket_slot()
            await self._discard_session_group()
            raise

    async def disconnect(self, close_code):
        self._release_socket_slot()
        await self._discard_session_group()
        logger.info("DetectionStreamConsumer disconnected (%s)", close_code)

    async def receive(self, text_data=None, bytes_data=None):
        ts = None
        conf = 0.35
        imgsz = 320
        image_input = None

        try:
            if not await self._check_session_active():
                return

            if bytes_data is not None or text_data is None:
                await self.send(text_data=json.dumps({"status": "error", "message": "Format frame biner tidak didukung"}))
                return

            if len(text_data) > self.MAX_WS_FRAME_TEXT_BYTES:
                await self.send(text_data=json.dumps({"status": "error", "message": "Payload frame terlalu besar"}))
                return

            data = json.loads(text_data)
            if not isinstance(data, dict):
                await self.send(text_data=json.dumps({"status": "error", "message": "Payload frame tidak valid"}))
                return

            if data.get("type") == "ping":
                await self.send(text_data=json.dumps({"type": "pong", "ts": data.get("ts")}))
                return

            image_input = data.get("frame") or data.get("image")
            ts = data.get("ts")
            raw_conf = data.get("conf", 0.35)
            raw_imgsz = data.get("imgsz", 320)
            if isinstance(raw_conf, bool) or isinstance(raw_imgsz, bool):
                raise ValueError("Parameter conf/imgsz harus berupa angka.")
            parsed_conf = float(raw_conf)
            if not math.isfinite(parsed_conf):
                raise ValueError("Parameter conf tidak valid.")
            conf = max(0.05, min(0.95, parsed_conf))
            imgsz = max(160, min(640, int(raw_imgsz)))

            if not isinstance(image_input, str) or not image_input:
                await self.send(text_data=json.dumps({"status": "error", "message": "No frame received"}))
                return

            cls = type(self)
            uid = str(self.ws_user["id"])
            now = time.monotonic()
            last_ts = cls._last_frame_ts_by_user.get(uid, 0.0)

            # Enforce per-socket, per-user FPS, and process-global inference bounds without queuing
            if (
                self._in_flight
                or cls._in_flight_global >= cls.MAX_CONCURRENT_INFERENCES
                or (last_ts > 0.0 and (now - last_ts) < cls.MIN_FRAME_INTERVAL_SEC)
            ):
                await self.send(text_data=json.dumps({"status": "busy", "ts": ts}))
                return

            cls._last_frame_ts_by_user[uid] = now
            self._in_flight = True
            cls._in_flight_global += 1
            try:
                loop = asyncio.get_running_loop()
                # Live WS stream always stays in fast mode with bounded frame resolution
                result = await loop.run_in_executor(
                    None,
                    DetectionService.detect_frame,
                    image_input,
                    imgsz,
                    conf,
                    0.45,
                    True,
                    self.WS_MAX_FRAME_PIXELS,
                )
            finally:
                self._in_flight = False
                cls._in_flight_global = max(0, cls._in_flight_global - 1)

            if self._evicted:
                return

            if ts is not None:
                result["ts"] = ts

            await self.send(text_data=json.dumps(result))

        except (ValueError, TypeError, OverflowError, json.JSONDecodeError) as e:
            await self.send(text_data=json.dumps({
                "status": "error",
                "message": str(e),
                "ts": ts,
            }))
        except Exception:
            logger.exception("DetectionStream error")
            await self.send(text_data=json.dumps({
                "status": "error",
                "message": "Gagal memproses frame gambar.",
                "ts": ts,
            }))

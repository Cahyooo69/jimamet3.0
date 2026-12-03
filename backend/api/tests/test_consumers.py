"""WebSocket consumer tests for authentication, authorization, and payload guards."""

import unittest
from unittest.mock import patch

from asgiref.sync import async_to_sync, sync_to_async
from channels.routing import URLRouter
from channels.testing import WebsocketCommunicator
from django.core.cache import cache

from api.routing import websocket_urlpatterns
from api.supabase_auth import AhliGiziUser, SupabaseUser, sign_ws_token

SAMPLE_CID = "00000000-0000-0000-0000-000000000001"


class TestWebSocketConsumers(unittest.TestCase):
    def setUp(self):
        from django.core.cache import caches
        from api.consumers import DetectionStreamConsumer

        cache.clear()
        caches["auth_revocations"].clear()
        DetectionStreamConsumer.reset_runtime_limits()
        self.app = URLRouter(websocket_urlpatterns)
        self.patient_a = SupabaseUser({"id": "user-a", "username": "alice", "email": "a@test.id", "full_name": "Alice"})
        self.patient_b = SupabaseUser({"id": "user-b", "username": "bob", "email": "b@test.id", "full_name": "Bob"})
        self.nutritionist = AhliGiziUser({"id": "doc-1", "username": "drsarah", "email": "d@test.id", "full_name": "Dr. Sarah"})

    def test_consultation_ws_rejects_unauthenticated(self):
        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/")
            connected, close_code = await comm.connect()
            self.assertFalse(connected)
            self.assertEqual(close_code, 4401)
            await comm.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.ConsultationModel.find_by_id")
    def test_consultation_ws_blocks_other_patient(self, mock_find):
        mock_find.return_value = {"id": SAMPLE_CID, "user_id": "user-a"}
        ticket_b = sign_ws_token(self.patient_b)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={ticket_b}")
            connected, close_code = await comm.connect()
            self.assertFalse(connected)
            self.assertEqual(close_code, 4403)
            await comm.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.ConsultationModel.find_by_id")
    def test_consultation_ws_accepts_owner_rejects_oversized_and_blocks_ticket_replay(self, mock_find):
        mock_find.return_value = {"id": SAMPLE_CID, "user_id": "user-a"}
        ticket_a = sign_ws_token(self.patient_a)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={ticket_a}")
            connected, _ = await comm.connect()
            self.assertTrue(connected)

            # Oversized payload (>16 KB) must return error without crashing
            await comm.send_to(text_data="x" * 20000)
            err = await comm.receive_json_from()
            self.assertEqual(err.get("type"), "error")

            # Heartbeat ping returns pong
            await comm.send_json_to({"type": "ping", "ts": 99})
            pong = await comm.receive_json_from()
            self.assertEqual(pong, {"type": "pong", "ts": 99})

            # Direct WS chat writes must be rejected so REST stays the single persisted path
            await comm.send_json_to({"message": "Halo dok", "sender": "nutritionist"})
            rejected = await comm.receive_json_from()
            self.assertEqual(rejected.get("type"), "error")
            await comm.disconnect()

            # Replaying the exact same single-use ws_token must be rejected (4401)
            replay = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={ticket_a}")
            connected2, close_code2 = await replay.connect()
            self.assertFalse(connected2)
            self.assertEqual(close_code2, 4401)
            await replay.disconnect()

        async_to_sync(run)()

    @patch("api.models.ConsultationModel.update_if_owned")
    @patch("api.models.ConsultationMessageModel.delete", return_value=True)
    @patch("api.models.ConsultationMessageModel.find_by_id")
    @patch("api.models.ConsultationMessageModel.create")
    @patch("api.models.ConsultationModel.find_by_id")
    def test_consultation_ws_receives_chat_delete_and_update_broadcasts(
        self,
        mock_consult_find,
        mock_msg_create,
        mock_msg_find,
        _mock_msg_del,
        mock_consult_update,
    ):
        from api.services.coach_chat_service import CoachChatService
        from api.services.consultation_service import ConsultationService

        open_c = {"id": SAMPLE_CID, "user_id": "user-a", "status": "pending", "handled_by": "Dr. Sarah"}
        mock_consult_find.return_value = open_c
        mock_msg_create.side_effect = [
            {
                "id": "msg-1",
                "consultation_id": SAMPLE_CID,
                "sender": "nutritionist",
                "message": "Halo Alice",
                "sent_at": "2026-11-30T12:00:00Z",
            },
            {
                "id": "msg-close",
                "consultation_id": SAMPLE_CID,
                "sender": "nutritionist",
                "message": "Konsultasi selesai",
                "sent_at": "2026-11-30T12:05:00Z",
            },
        ]
        mock_msg_find.return_value = {
            "id": "msg-1",
            "consultation_id": SAMPLE_CID,
            "sender": "nutritionist",
        }
        mock_consult_update.side_effect = lambda cid, payload, **_kw: {**open_c, **payload}

        ticket_a = sign_ws_token(self.patient_a)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={ticket_a}")
            connected, _ = await comm.connect()
            self.assertTrue(connected)

            await sync_to_async(CoachChatService.send_chat)(SAMPLE_CID, self.nutritionist, "Halo Alice")
            ev1 = await comm.receive_json_from()
            self.assertEqual(ev1["type"], "chat_message")
            self.assertEqual(ev1["id"], "msg-1")

            await sync_to_async(CoachChatService.delete_chat)("msg-1", self.nutritionist)
            ev2 = await comm.receive_json_from()
            self.assertEqual(ev2, {"type": "chat_deleted", "id": "msg-1"})

            await sync_to_async(ConsultationService.update_consultation)(
                SAMPLE_CID,
                {"status": "completed", "nutritionist_notes": "Kurangi gula tambahan."},
                self.nutritionist,
            )
            ev3 = await comm.receive_json_from()
            ev4 = await comm.receive_json_from()
            types = {ev3["type"], ev4["type"]}
            self.assertEqual(types, {"chat_message", "consultation_updated"})
            update_ev = ev4 if ev4["type"] == "consultation_updated" else ev3
            self.assertEqual(update_ev["status"], "completed")
            self.assertEqual(update_ev["nutritionist_notes"], "Kurangi gula tambahan.")

            await comm.disconnect()

        async_to_sync(run)()

    def test_detection_stream_ws_requires_auth_and_handles_ping(self):
        ticket = sign_ws_token(self.patient_a)

        async def run():
            unauth = WebsocketCommunicator(self.app, "/ws/detect-stream/")
            connected, code = await unauth.connect()
            self.assertFalse(connected)
            self.assertEqual(code, 4401)
            await unauth.disconnect()

            authed = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={ticket}")
            connected2, _ = await authed.connect()
            self.assertTrue(connected2)
            await authed.send_json_to({"type": "ping", "ts": 12345})
            pong = await authed.receive_json_from()
            self.assertEqual(pong, {"type": "pong", "ts": 12345})
            await authed.disconnect()

        async_to_sync(run)()

    def test_detection_stream_ws_rejects_nutritionist_role(self):
        doc_ticket = sign_ws_token(self.nutritionist)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={doc_ticket}")
            connected, code = await comm.connect()
            self.assertFalse(connected)
            self.assertEqual(code, 4403)
            await comm.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.DetectionService.detect_frame")
    def test_detection_stream_ws_forces_fast_mode_even_when_client_requests_slow(self, mock_detect):
        mock_detect.return_value = {"status": "success", "detections": [], "count": 0}
        ticket = sign_ws_token(self.patient_a)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={ticket}")
            connected, _ = await comm.connect()
            self.assertTrue(connected)
            await comm.send_json_to({"frame": "ZmFrZQ==", "fast": False, "ts": 77})
            resp = await comm.receive_json_from()
            self.assertEqual(resp["status"], "success")
            self.assertEqual(resp["ts"], 77)
            await comm.disconnect()

        async_to_sync(run)()
        self.assertEqual(mock_detect.call_count, 1)
        # 5th positional argument is fast_mode — must always be True over WS
        self.assertIs(mock_detect.call_args[0][4], True)

    def test_ws_origin_validator_supports_mobile_and_cors_web_in_production(self):
        from django.test import override_settings
        from config.asgi import WebSocketOriginValidator

        guarded_app = WebSocketOriginValidator(self.app)

        with override_settings(
            DEBUG=False,
            ALLOWED_HOSTS=["api.jimamet.id"],
            CORS_ALLOWED_ORIGINS=["https://app.jimamet.id"],
            CORS_ALLOWED_ORIGIN_REGEXES=[],
        ):
            t_mobile = sign_ws_token(self.patient_a)
            t_web = sign_ws_token(self.patient_a)
            t_evil = sign_ws_token(self.patient_a)

            async def run():
                # 1. Native mobile client (no Origin header) -> accepted
                c_mobile = WebsocketCommunicator(guarded_app, f"/ws/detect-stream/?ws_token={t_mobile}")
                ok_m, _ = await c_mobile.connect()
                self.assertTrue(ok_m)
                await c_mobile.disconnect()

                # 2. Browser from CORS_ALLOWED_ORIGINS -> accepted
                c_web = WebsocketCommunicator(
                    guarded_app,
                    f"/ws/detect-stream/?ws_token={t_web}",
                    headers=[(b"origin", b"https://app.jimamet.id")],
                )
                ok_w, _ = await c_web.connect()
                self.assertTrue(ok_w)
                await c_web.disconnect()

                # 3. Unlisted browser origin -> rejected before consumer
                c_evil = WebsocketCommunicator(
                    guarded_app,
                    f"/ws/detect-stream/?ws_token={t_evil}",
                    headers=[(b"origin", b"https://evil.example")],
                )
                ok_e, _ = await c_evil.connect()
                self.assertFalse(ok_e)
                await c_evil.disconnect()

                # 4. Blank or malformed Origin headers -> rejected cleanly without ValueError crash
                for bad_origin in (b"", b"https://evil.com:badport", b"http://[::1"):
                    t_bad = sign_ws_token(self.patient_a)
                    c_bad = WebsocketCommunicator(
                        guarded_app,
                        f"/ws/detect-stream/?ws_token={t_bad}",
                        headers=[(b"origin", bad_origin)],
                    )
                    ok_bad, _ = await c_bad.connect()
                    self.assertFalse(ok_bad)
                    await c_bad.disconnect()

            async_to_sync(run)()

    @patch("api.consumers.ConsultationModel.find_by_id")
    def test_consultation_ws_blocks_non_owning_nutritionist(self, mock_find):
        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        mock_find.return_value = {
            "id": SAMPLE_CID,
            "user_id": "user-a",
            "handled_by": "Dr. Sarah",
            "handled_by_id": "doc-1",
        }
        owner_ticket = sign_ws_token(self.nutritionist)
        other_ticket = sign_ws_token(other_doc)

        async def run():
            comm_owner = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={owner_ticket}")
            ok_owner, _ = await comm_owner.connect()
            self.assertTrue(ok_owner)
            await comm_owner.disconnect()

            comm_other = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={other_ticket}")
            ok_other, code_other = await comm_other.connect()
            self.assertFalse(ok_other)
            self.assertEqual(code_other, 4403)
            await comm_other.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.ConsultationModel.find_by_id")
    def test_consultation_ws_binary_frame_handled_cleanly_without_group_leak(self, mock_find):
        from channels.layers import get_channel_layer

        mock_find.return_value = {"id": SAMPLE_CID, "user_id": "user-a"}
        ticket_a = sign_ws_token(self.patient_a)

        async def run():
            comm = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={ticket_a}")
            connected, _ = await comm.connect()
            self.assertTrue(connected)

            await comm.send_to(bytes_data=b"\x00\x01\x02")
            err = await comm.receive_json_from()
            self.assertEqual(err.get("type"), "error")

            # >4300-digit JSON integer triggers Python ValueError (not JSONDecodeError); must not crash/leak
            await comm.send_to(text_data='{"type":"ping","ts":' + ("1" * 5000) + "}")
            err_int = await comm.receive_json_from()
            self.assertEqual(err_int.get("type"), "error")

            # Connection remains healthy after binary/malformed frames and cleans up group on disconnect
            await comm.send_json_to({"type": "ping", "ts": 55})
            pong = await comm.receive_json_from()
            self.assertEqual(pong, {"type": "pong", "ts": 55})
            await comm.disconnect()

            layer = get_channel_layer()
            self.assertFalse(layer.groups.get(f"consultation_{SAMPLE_CID}"))

        async_to_sync(run)()

    @patch("api.services.consultation_service.ConsultationModel.delete_if_owned", return_value=True)
    @patch("api.services.consultation_service.ConsultationMessageModel.create")
    @patch("api.services.consultation_service.ConsultationModel.claim_if_unclaimed")
    @patch("api.services.coach_chat_service.ConsultationMessageModel.create")
    @patch("api.models.ConsultationModel.find_by_id")
    def test_consultation_ws_evicts_preconnected_non_owning_nutritionist_on_claim_and_delete(
        self,
        mock_find,
        mock_chat_create,
        mock_claim,
        mock_welcome_create,
        _mock_del,
    ):
        from api.services.coach_chat_service import CoachChatService
        from api.services.consultation_service import ConsultationService

        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        unclaimed = {"id": SAMPLE_CID, "user_id": "user-a", "status": "pending", "handled_by": "", "handled_by_id": None}
        claimed = {
            "id": SAMPLE_CID,
            "user_id": "user-a",
            "status": "pending",
            "handled_by": "Dr. Sarah",
            "handled_by_id": "doc-1",
        }
        mock_find.return_value = unclaimed
        mock_claim.side_effect = lambda cid, payload, **_kw: {**unclaimed, **payload}
        mock_welcome_create.return_value = {
            "id": "m-welcome",
            "message": "Halo! Saya Dr. Sarah",
            "sent_at": "2026-12-01T10:00:00Z",
        }
        mock_chat_create.return_value = {
            "id": "m-priv",
            "message": "Pesan klinis privat",
            "sent_at": "2026-12-01T10:01:00Z",
        }

        t_other = sign_ws_token(other_doc)
        t_patient = sign_ws_token(self.patient_a)

        async def run():
            comm_other = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={t_other}")
            comm_patient = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={t_patient}")
            ok1, _ = await comm_other.connect()
            ok2, _ = await comm_patient.connect()
            self.assertTrue(ok1 and ok2)

            # Dr. Sarah claims consultation -> Dr. Budi must be evicted with 4403 before seeing welcome/notes/chat
            await sync_to_async(ConsultationService.update_consultation)(
                SAMPLE_CID,
                {"handled_by": "", "nutritionist_notes": "Catatan rahasia"},
                self.nutritionist,
            )
            evict_msg = await comm_other.receive_output(timeout=2)
            self.assertEqual(evict_msg["type"], "websocket.close")
            self.assertEqual(evict_msg["code"], 4403)
            self.assertTrue(await comm_other.receive_nothing(timeout=0.1))

            # Patient still receives welcome chat_message and consultation_updated
            p_ev1 = await comm_patient.receive_json_from()
            p_ev2 = await comm_patient.receive_json_from()
            self.assertEqual({p_ev1["type"], p_ev2["type"]}, {"chat_message", "consultation_updated"})

            # Private chat after claim reaches patient, never evicted Dr. Budi
            mock_find.return_value = claimed
            await sync_to_async(CoachChatService.send_chat)(SAMPLE_CID, self.nutritionist, "Pesan klinis privat")
            p_chat = await comm_patient.receive_json_from()
            self.assertEqual(p_chat["message"], "Pesan klinis privat")
            self.assertTrue(await comm_other.receive_nothing(timeout=0.1))

            # Deleting consultation closes remaining listener with 4404
            await sync_to_async(ConsultationService.delete_consultation)(SAMPLE_CID, self.nutritionist)
            del_close = await comm_patient.receive_output(timeout=2)
            self.assertEqual(del_close["type"], "websocket.close")
            self.assertEqual(del_close["code"], 4404)

            await comm_other.disconnect()
            await comm_patient.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.ConsultationModel.find_by_id")
    def test_ws_ticket_and_active_sockets_revoked_on_logout_without_breaking_other_device(self, mock_find):
        from api.services.auth_service import AuthService
        from api.supabase_auth import sign_user_token

        mock_find.return_value = {"id": SAMPLE_CID, "user_id": "user-a"}
        tok_web = sign_user_token("user-a")
        tok_mobile = sign_user_token("user-a")

        t_web_chat = sign_ws_token(self.patient_a, auth_token=tok_web)
        t_web_detect = sign_ws_token(self.patient_a, auth_token=tok_web)
        t_web_unused = sign_ws_token(self.patient_a, auth_token=tok_web)
        t_mob_detect = sign_ws_token(self.patient_a, auth_token=tok_mobile)

        async def run():
            comm_web_chat = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={t_web_chat}")
            comm_web_detect = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t_web_detect}")
            comm_mob_detect = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t_mob_detect}")
            self.assertTrue((await comm_web_chat.connect())[0])
            self.assertTrue((await comm_web_detect.connect())[0])
            self.assertTrue((await comm_mob_detect.connect())[0])

            # Logout web session -> active web sockets close with 4401 and unused web ticket is rejected
            await sync_to_async(AuthService.logout)(self.patient_a, tok_web)
            close_chat = await comm_web_chat.receive_output(timeout=2)
            close_detect = await comm_web_detect.receive_output(timeout=2)
            self.assertEqual(close_chat, {"type": "websocket.close", "code": 4401})
            self.assertEqual(close_detect, {"type": "websocket.close", "code": 4401})
            # Revoked detection socket frees its concurrency slot immediately (only mobile socket remains)
            from api.consumers import DetectionStreamConsumer
            self.assertEqual(DetectionStreamConsumer._total_active_sockets, 1)

            comm_unused = WebsocketCommunicator(self.app, f"/ws/consultation/{SAMPLE_CID}/?ws_token={t_web_unused}")
            ok_unused, code_unused = await comm_unused.connect()
            self.assertFalse(ok_unused)
            self.assertEqual(code_unused, 4401)
            await comm_unused.disconnect()

            # Mobile session remains completely unaffected
            await comm_mob_detect.send_json_to({"type": "ping", "ts": 777})
            pong = await comm_mob_detect.receive_json_from()
            self.assertEqual(pong, {"type": "pong", "ts": 777})

            await comm_web_chat.disconnect()
            await comm_web_detect.disconnect()
            await comm_mob_detect.disconnect()

        async_to_sync(run)()

    @patch("api.consumers.DetectionService.detect_frame")
    def test_detection_stream_ws_enforces_socket_cap_fps_throttle_and_pixel_cap(self, mock_detect):
        import io
        from PIL import Image
        from api.consumers import DetectionStreamConsumer
        from api.services.detection_service import DetectionService

        mock_detect.return_value = {"status": "success", "detections": [], "count": 0}
        t1 = sign_ws_token(self.patient_a)
        t2 = sign_ws_token(self.patient_a)
        t3 = sign_ws_token(self.patient_a)
        t4 = sign_ws_token(self.patient_a)

        async def run():
            c1 = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t1}")
            c2 = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t2}")
            c3 = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t3}")

            self.assertTrue((await c1.connect())[0])
            self.assertTrue((await c2.connect())[0])

            # 3rd concurrent socket for same user rejected with 4429
            ok3, code3 = await c3.connect()
            self.assertFalse(ok3)
            self.assertEqual(code3, 4429)
            await c3.disconnect()

            # Back-to-back frames within MIN_FRAME_INTERVAL_SEC throttle 2nd frame to 'busy'
            await c1.send_json_to({"frame": "ZmFrZQ==", "ts": 1})
            r1 = await c1.receive_json_from()
            self.assertEqual(r1["status"], "success")
            await c2.send_json_to({"frame": "ZmFrZQ==", "ts": 2})
            r2 = await c2.receive_json_from()
            self.assertEqual(r2["status"], "busy")
            self.assertEqual(mock_detect.call_count, 1)
            self.assertEqual(mock_detect.call_args[0][5], DetectionStreamConsumer.WS_MAX_FRAME_PIXELS)

            # Binary frame, non-dict JSON, and bool/NaN params return clean errors
            await c1.send_to(bytes_data=b"\x01\x02")
            self.assertEqual((await c1.receive_json_from())["status"], "error")
            await c1.send_to(text_data="[1,2,3]")
            self.assertEqual((await c1.receive_json_from())["status"], "error")
            await c1.send_json_to({"frame": "ZmFrZQ==", "conf": True})
            self.assertEqual((await c1.receive_json_from())["status"], "error")
            await c1.send_to(text_data='{"frame":"ZmFrZQ==","imgsz":1e400}')
            self.assertEqual((await c1.receive_json_from())["status"], "error")

            # Disconnecting frees slot so new socket succeeds
            await c2.disconnect()
            c4 = WebsocketCommunicator(self.app, f"/ws/detect-stream/?ws_token={t4}")
            self.assertTrue((await c4.connect())[0])

            await c1.disconnect()
            await c4.disconnect()
            self.assertEqual(DetectionStreamConsumer._total_active_sockets, 0)

        async_to_sync(run)()

        # Header-only pixel cap check rejects >1080p frames before RGB decompression
        buf = io.BytesIO()
        Image.new("L", (2000, 1200), 0).save(buf, format="PNG")
        with self.assertRaises(ValueError):
            DetectionService.load_image(buf.getvalue(), max_pixels=DetectionStreamConsumer.WS_MAX_FRAME_PIXELS)

    def test_detection_stream_ws_releases_slot_on_unexpected_consumer_crash(self):
        """If Redis/ASGI raises inside __call__ without firing disconnect(), socket slot must still be released."""
        from channels.generic.websocket import AsyncWebsocketConsumer
        from api.consumers import DetectionStreamConsumer

        consumer = DetectionStreamConsumer()
        consumer.ws_user = {"id": "user-crash"}
        consumer._counted_socket = True
        DetectionStreamConsumer._total_active_sockets = 1
        DetectionStreamConsumer._active_sockets_by_user["user-crash"] = 1

        async def _boom(_self, _scope, _receive, _send):
            raise TimeoutError("Simulated Redis brpop timeout")

        async def run():
            with patch.object(AsyncWebsocketConsumer, "__call__", _boom):
                with self.assertRaises(TimeoutError):
                    await consumer({}, None, None)

        async_to_sync(run)()
        self.assertEqual(DetectionStreamConsumer._total_active_sockets, 0)
        self.assertNotIn("user-crash", DetectionStreamConsumer._active_sockets_by_user)


if __name__ == "__main__":
    unittest.main()

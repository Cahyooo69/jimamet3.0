import base64
import io
import unittest
from unittest.mock import patch

from PIL import Image
from rest_framework.test import APIClient

from api import cache as app_cache
from api.services import (
    AnalysisService,
    AuthService,
    CoachChatService,
    ConsultationService,
    DetectionService,
    PredictionService,
    ProfileService,
)
from api.supabase_auth import (
    AhliGiziUser,
    SupabaseUser,
    authenticate_ws_query,
    hash_password,
    sign_ws_token,
    verify_nutritionist_token,
    verify_user_token,
)

SAMPLE_UUID = "00000000-0000-0000-0000-000000000001"


def _make_sample_jpeg_data_uri() -> str:
    img = Image.new("RGB", (64, 64), color=(120, 200, 80))
    buf = io.BytesIO()
    img.save(buf, format="JPEG")
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class TestSecurityAndCoreFixes(unittest.TestCase):
    def setUp(self):
        from django.core.cache import cache, caches
        from django.test import override_settings

        # Ensure local backend/.env DATABASE_URL does not switch REST-mocked unit tests into postgres mode
        db_override = override_settings(DATABASE_URL="")
        db_override.enable()
        self.addCleanup(db_override.disable)

        cache.clear()
        caches["auth_revocations"].clear()
        self.client = APIClient()
        self.patient_a = SupabaseUser({"id": "user-a", "username": "alice", "email": "a@test.id", "full_name": "Alice"})
        self.patient_b = SupabaseUser({"id": "user-b", "username": "bob", "email": "b@test.id", "full_name": "Bob"})
        self.nutritionist = AhliGiziUser({"id": "doc-1", "username": "drsarah", "email": "d@test.id", "full_name": "Dr. Sarah"})

    # ── Auth, Ownership, UUID Validation & Error Sanitization ──
    def test_consultation_and_chat_endpoints_require_auth_and_uuid(self):
        for method, path in [
            ("get", "/api/consultations/"),
            ("get", f"/api/consultations/{SAMPLE_UUID}/patient/"),
            ("patch", f"/api/consultations/{SAMPLE_UUID}/update/"),
            ("delete", f"/api/consultations/{SAMPLE_UUID}/delete/"),
            ("get", f"/api/consultations/{SAMPLE_UUID}/chat/"),
            ("post", f"/api/consultations/{SAMPLE_UUID}/chat/send/"),
            ("post", f"/api/consultations/{SAMPLE_UUID}/chat/status/"),
            ("patch", f"/api/chat/{SAMPLE_UUID}/edit/"),
            ("delete", f"/api/chat/{SAMPLE_UUID}/delete/"),
            ("post", "/api/detect-food/"),
            ("post", "/api/detect-frame/"),
            ("post", "/api/detect-video/"),
        ]:
            resp = getattr(self.client, method)(path)
            self.assertEqual(resp.status_code, 401, f"{method.upper()} {path} should require auth")

        # Non-UUID path IDs must be rejected by URL router before hitting PostgREST
        self.assertEqual(self.client.get("/api/consultations/not-a-uuid/patient/").status_code, 404)
        self.assertEqual(self.client.delete("/api/food/not-a-uuid/delete/").status_code, 404)

    def test_500_errors_do_not_leak_internal_exception_details(self):
        with patch("api.services.auth_service.AuthService.login", side_effect=RuntimeError("Supabase SELECT on 'users' failed: secret_col")):
            resp = self.client.post("/api/auth/login/", {"username": "alice", "password": "Password123!"}, format="json")
        self.assertEqual(resp.status_code, 500)
        self.assertNotIn("Supabase", resp.json().get("error", ""))
        self.assertNotIn("secret_col", resp.json().get("error", ""))

    def test_login_rate_throttle_blocks_brute_force(self):
        with patch("api.services.auth_service.AuthService.login", side_effect=ValueError("Username atau password salah.")):
            statuses = [
                self.client.post("/api/auth/login/", {"username": "alice", "password": "wrong"}, format="json").status_code
                for _ in range(11)
            ]
        self.assertEqual(statuses[:10], [401] * 10)
        self.assertEqual(statuses[10], 429)

    def test_register_validates_username_email_and_password(self):
        with self.assertRaises(ValueError):
            AuthService.register("ab", "alice@test.id", "StrongPass1!")  # username too short
        with self.assertRaises(ValueError):
            AuthService.register("alice_ok", "not-an-email", "StrongPass1!")
        with self.assertRaises(ValueError):
            AuthService.register("alice_ok", "alice@test.id", "short")
        with self.assertRaises(ValueError):
            AuthService.register("alice_ok", "alice@test.id", "12345678")  # digits only

    @patch("api.services.auth_service.supabase.select", return_value=[{"id": "doc-1", "username": "drsarah"}])
    @patch("api.services.auth_service.UserModel.find_by_username", return_value=None)
    def test_register_rejects_nutritionist_username_collision(self, _mock_user, _mock_doc):
        with self.assertRaises(ValueError):
            AuthService.register("DrSarah", "fake@test.id", "StrongPass1!")

    @patch("api.services.auth_service.supabase.select", return_value=[])
    @patch("api.services.auth_service.UserModel.find_by_username")
    def test_multi_device_user_login_and_per_device_logout(self, mock_find_user, _mock_doc):
        mock_find_user.return_value = {
            "id": "user-a",
            "username": "alice",
            "email": "a@test.id",
            "full_name": "Alice",
            "password": hash_password("StrongPass1!"),
        }
        web_login = AuthService.login("Alice", "StrongPass1!")
        mobile_login = AuthService.login("alice", "StrongPass1!")
        self.assertTrue(web_login["token"].startswith("usr_"))
        self.assertTrue(mobile_login["token"].startswith("usr_"))
        self.assertNotEqual(web_login["token"], mobile_login["token"])
        self.assertEqual(verify_user_token(web_login["token"]), "user-a")
        self.assertEqual(verify_user_token(mobile_login["token"]), "user-a")

        # Logging out on web must NOT revoke mobile session
        AuthService.logout(self.patient_a, web_login["token"])
        self.assertIsNone(verify_user_token(web_login["token"]))
        self.assertEqual(verify_user_token(mobile_login["token"]), "user-a")

    @patch("api.services.consultation_service.ConsultationModel.find_by_user")
    @patch("api.services.consultation_service.ConsultationModel.find_all")
    def test_list_consultations_scoped_by_role(self, mock_all, mock_by_user):
        mock_by_user.return_value = [
            {"id": "c-a", "user_id": "user-a", "coach_message": "hi", "status": "pending", "users": {"full_name": "Alice", "email": "a@test.id"}}
        ]
        mock_all.return_value = mock_by_user.return_value + [
            {"id": "c-b", "user_id": "user-b", "coach_message": "yo", "status": "pending", "users": {"full_name": "Bob", "email": "b@test.id"}}
        ]
        patient_rows = ConsultationService.list_consultations(self.patient_a)
        doc_rows = ConsultationService.list_consultations(self.nutritionist)
        self.assertEqual(len(patient_rows), 1)
        self.assertEqual(patient_rows[0]["full_name"], "Alice")
        self.assertEqual(len(doc_rows), 2)

    @patch("api.services.consultation_service.ConsultationMessageModel.create")
    @patch("api.services.consultation_service.ConsultationModel.delete_if_owned", return_value=True)
    @patch("api.services.consultation_service.ConsultationModel.claim_if_unclaimed")
    @patch("api.services.consultation_service.ConsultationModel.update_if_owned")
    @patch("api.services.consultation_service.ConsultationModel.find_by_id")
    def test_update_consultation_derives_handled_by_from_authenticated_nutritionist(
        self, mock_find, mock_update, mock_claim, mock_del_c, mock_msg_create
    ):
        mock_find.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending"}
        mock_claim.side_effect = lambda cid, payload, **_kw: {"id": cid, **payload}
        mock_update.side_effect = lambda cid, payload, **_kw: {"id": cid, **payload}
        mock_msg_create.return_value = {"id": "m-auto", "message": "Halo!", "sent_at": "2026-11-30T12:00:00Z"}

        res = ConsultationService.update_consultation("c-a", {"handled_by": "Fake Doctor"}, self.nutritionist)
        self.assertEqual(res["handled_by"], "Dr. Sarah")
        self.assertIn("welcome_message", res)
        self.assertEqual(mock_msg_create.call_count, 1)

        # Concurrent claim race (0 rows matched in claim_if_unclaimed) must raise PermissionError
        mock_claim.side_effect = None
        mock_claim.return_value = {}
        with self.assertRaises(PermissionError):
            ConsultationService.update_consultation("c-a", {"handled_by": ""}, self.nutritionist)

        # Second nutritionist cannot hijack, overwrite notes, complete, or delete Dr. Sarah's consultation
        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        mock_find.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending", "handled_by": "Dr. Sarah"}
        for forbidden_payload in (
            {"handled_by": "auto"},
            {"nutritionist_notes": "Timpa catatan Dr. Sarah"},
            {"status": "completed", "nutritionist_notes": "Tutup paksa"},
        ):
            with self.assertRaises(PermissionError):
                ConsultationService.update_consultation("c-a", forbidden_payload, other_doc)
        with self.assertRaises(PermissionError):
            ConsultationService.delete_consultation("c-a", other_doc)

        # Owning nutritionist completing emits closing message once; re-completing does not duplicate
        ConsultationService.update_consultation("c-a", {"status": "completed", "nutritionist_notes": "Baik"}, self.nutritionist)
        self.assertEqual(mock_msg_create.call_count, 2)

        mock_find.return_value = {"id": "c-a", "user_id": "user-a", "status": "completed", "handled_by": "Dr. Sarah"}
        ConsultationService.update_consultation("c-a", {"status": "completed", "nutritionist_notes": "Revisi"}, self.nutritionist)
        self.assertEqual(mock_msg_create.call_count, 2)
        self.assertTrue(ConsultationService.delete_consultation("c-a", self.nutritionist))
        mock_del_c.assert_called_once_with(
            "c-a",
            owner_id="",
            owner_name="Dr. Sarah",
            include_handler_id=True,
        )

    @patch("api.services.consultation_service.FoodRecordModel.find_by_user", return_value=[])
    @patch("api.services.profile_service.UserModel.find_by_id")
    @patch("api.services.consultation_service.ConsultationModel.find_by_id")
    def test_patient_details_strips_token_and_blocks_other_patient(self, mock_find_c, mock_find_u, mock_food):
        mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending"}
        mock_find_u.return_value = {"id": "user-a", "password": "secret-hash", "token": "live-session-token", "full_name": "Alice"}

        with self.assertRaises(PermissionError):
            ConsultationService.get_patient_details("c-a", self.patient_b)

        details = ConsultationService.get_patient_details("c-a", self.nutritionist)
        self.assertEqual(details["profile"]["user_id"], "user-a")
        self.assertFalse(details["food_history_error"])
        self.assertNotIn("password", details["profile"])
        self.assertNotIn("token", details["profile"])

        # Food query failure must surface food_history_error=True instead of pretending 0 kcal
        mock_food.side_effect = RuntimeError("Supabase timeout")
        degraded = ConsultationService.get_patient_details("c-a", self.nutritionist)
        self.assertTrue(degraded["food_history_error"])
        self.assertEqual(degraded["food_history"], [])

    @patch("api.services.coach_chat_service.ConsultationMessageModel.create")
    @patch("api.services.coach_chat_service.ConsultationModel.find_by_id")
    def test_chat_derives_sender_from_role_and_blocks_other_patient(self, mock_find_c, mock_create):
        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending", "handled_by": ""}
        mock_create.side_effect = lambda row: {"id": "m1", "sent_at": "2026-11-28T00:00:00Z", **row}

        with self.assertRaises(PermissionError):
            CoachChatService.send_chat("c-a", self.patient_b, "spoofed")

        # Nutritionist must claim consultation before sending chat
        with self.assertRaises(PermissionError):
            CoachChatService.send_chat("c-a", self.nutritionist, "Belum diklaim")

        msg = CoachChatService.send_chat("c-a", self.patient_a, "Halo dok")
        self.assertEqual(msg["sender"], "user")

        mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending", "handled_by": "Dr. Sarah"}
        with self.assertRaises(PermissionError):
            CoachChatService.send_chat("c-a", other_doc, "Intervensi dokter lain")

        doc_msg = CoachChatService.send_chat("c-a", self.nutritionist, "Halo pasien")
        self.assertEqual(doc_msg["sender"], "nutritionist")

    @patch("api.services.coach_chat_service.ConsultationModel.find_by_id")
    def test_chat_rejects_completed_and_cancelled_consultations(self, mock_find_c):
        for closed_status in ("completed", "cancelled"):
            mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": closed_status, "handled_by": "Dr. Sarah"}
            with self.assertRaises(ValueError):
                CoachChatService.send_chat("c-a", self.patient_a, "Masih bisa kirim?")
            with self.assertRaises(ValueError):
                CoachChatService.send_chat("c-a", self.nutritionist, "Balasan telat")

    @patch("api.services.coach_chat_service.ConsultationMessageModel.delete", return_value=True)
    @patch("api.services.coach_chat_service.ConsultationModel.find_by_id")
    @patch("api.services.coach_chat_service.ConsultationMessageModel.find_by_id")
    def test_delete_chat_enforces_sender_ownership_and_blocks_closed_consultations(
        self, mock_find_m, mock_find_c, mock_del
    ):
        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": "pending", "handled_by": "Dr. Sarah"}
        mock_find_m.return_value = {"id": "m1", "consultation_id": "c-a", "sender": "nutritionist"}

        # Patient and non-owning nutritionist must NOT delete Dr. Sarah's message
        with self.assertRaises(PermissionError):
            CoachChatService.delete_chat("m1", self.patient_a)
        with self.assertRaises(PermissionError):
            CoachChatService.delete_chat("m1", other_doc)

        # Owning nutritionist CAN delete own message while consultation is pending
        self.assertTrue(CoachChatService.delete_chat("m1", self.nutritionist))
        mock_del.assert_called_once_with("m1")

        # Nutritionist must NOT delete patient's message
        mock_find_m.return_value = {"id": "m2", "consultation_id": "c-a", "sender": "user"}
        with self.assertRaises(PermissionError):
            CoachChatService.delete_chat("m2", self.nutritionist)

        # Nobody can delete messages once consultation is completed or cancelled
        for closed_status in ("completed", "cancelled"):
            mock_find_c.return_value = {"id": "c-a", "user_id": "user-a", "status": closed_status}
            with self.assertRaises(ValueError):
                CoachChatService.delete_chat("m2", self.patient_a)

    def test_message_models_fetch_latest_rows_and_return_chronological_order(self):
        from api.models import CoachMessageModel, ConsultationMessageModel

        desc_rows = [
            {"id": "m3", "sent_at": "2026-11-29T10:03:00Z"},
            {"id": "m2", "sent_at": "2026-11-29T10:02:00Z"},
            {"id": "m1", "sent_at": "2026-11-29T10:01:00Z"},
        ]
        with patch("api.models.coach_message_model.supabase.select", return_value=desc_rows) as mock_coach:
            coach_msgs = CoachMessageModel.find_by_session("sess-1", limit=200)
            self.assertEqual(mock_coach.call_args[0][1]["order"], "sent_at.desc")
            self.assertEqual([m["id"] for m in coach_msgs], ["m1", "m2", "m3"])

        # Tied timestamps (legacy batch inserts) must always keep user prompt before AI reply
        tied_desc_rows = [
            {"id": "u2", "sender": "user", "sent_at": "2026-12-02T14:44:10.123456+00:00"},
            {"id": "a2", "sender": "ai", "sent_at": "2026-12-02T14:44:10.123456+00:00"},
            {"id": "u1", "sender": "user", "sent_at": "2026-12-02T14:43:05.000000+00:00"},
            {"id": "a1", "sender": "ai", "sent_at": "2026-12-02T14:43:05.000000+00:00"},
        ]
        with patch("api.models.coach_message_model.supabase.select", return_value=tied_desc_rows):
            ordered_tied = CoachMessageModel.find_by_session("sess-1", limit=200)
            self.assertEqual([m["id"] for m in ordered_tied], ["u1", "a1", "u2", "a2"])

        with patch("api.models.consultation_message_model.supabase.select", return_value=desc_rows) as mock_cons:
            cons_msgs = ConsultationMessageModel.find_by_consultation("cons-1", limit=200)
            self.assertEqual(mock_cons.call_args[0][1]["order"], "sent_at.desc")
            self.assertEqual([m["id"] for m in cons_msgs], ["m1", "m2", "m3"])

    def test_patient_only_endpoints_block_nutritionist_and_validate_referral_length(self):
        with self.assertRaises(ValueError):
            ConsultationService.create_consultation("user-a", "   ")
        with self.assertRaises(ValueError):
            ConsultationService.create_consultation("user-a", "x" * 2001)

        self.client.force_authenticate(user=self.nutritionist)
        for method, path, payload in [
            ("post", "/api/consultations/create/", {"coach_message": "tes"}),
            ("get", "/api/coach/sessions/", None),
            ("post", "/api/coach/sessions/create/", {"title": "Tes"}),
            ("post", f"/api/coach/sessions/{SAMPLE_UUID}/chat/", {"message": "Halo"}),
        ]:
            resp = getattr(self.client, method)(path, payload, format="json")
            self.assertEqual(resp.status_code, 403, f"Nutritionist must get 403 on {method.upper()} {path}")

    @patch("api.services.consultation_service.ConsultationModel.create")
    def test_consultation_create_rate_throttle_limits_spam(self, mock_create):
        mock_create.side_effect = lambda row: {"id": SAMPLE_UUID, **row}
        self.client.force_authenticate(user=self.patient_a)
        statuses = [
            self.client.post("/api/consultations/create/", {"coach_message": "Butuh ahli gizi"}, format="json").status_code
            for _ in range(11)
        ]
        self.assertEqual(statuses[:10], [201] * 10)
        self.assertEqual(statuses[10], 429)

    # ── Signed Nutritionist Token, Logout Revocation & Single-Use WS Ticket ──
    @patch("api.services.auth_service.supabase.select")
    def test_nutritionist_login_rejects_plaintext_and_issues_signed_revocable_token(self, mock_select):
        mock_select.return_value = [{"id": "doc-1", "username": "drsarah", "password": "Gizi1234!"}]
        with patch("api.services.auth_service.UserModel.find_by_username", return_value=None):
            with self.assertRaises(ValueError):
                AuthService.login("drsarah", "Gizi1234!")

        mock_select.return_value = [{"id": "doc-1", "username": "drsarah", "password": hash_password("Gizi1234!")}]
        res = AuthService.login("drsarah", "Gizi1234!")
        token = res["token"]
        self.assertTrue(token.startswith("ag_"))
        self.assertEqual(verify_nutritionist_token(token), "doc-1")
        self.assertIsNone(verify_nutritionist_token("ahligizi_doc-1"))

        AuthService.logout(self.nutritionist, token)
        self.assertIsNone(verify_nutritionist_token(token))

    def test_user_logout_evicts_cached_token_immediately(self):
        token = "abc123token"
        app_cache.set(app_cache.key_auth_token(token), {"id": "user-a", "username": "alice"}, 300)
        with patch("api.services.auth_service.UserModel.update"):
            AuthService.logout(self.patient_a, token)
        self.assertIsNone(app_cache.get(app_cache.key_auth_token(token)))

    def test_ws_ticket_is_single_use_and_rejects_forgery_and_raw_token(self):
        ticket = sign_ws_token(self.patient_a)
        parsed = authenticate_ws_query(f"ws_token={ticket}".encode())
        self.assertEqual(parsed, {"id": "user-a", "role": "user"})
        # Replaying the exact same ticket must fail
        self.assertIsNone(authenticate_ws_query(f"ws_token={ticket}".encode()))
        # Raw permanent ?token= query param is no longer accepted on WebSockets
        self.assertIsNone(authenticate_ws_query(b"token=permanent-session-token"))
        self.assertIsNone(authenticate_ws_query(b"ws_token=forged-token"))
        self.assertIsNone(authenticate_ws_query(b""))

    def test_local_date_str_handles_utc_and_offset_timestamps_without_double_shift(self):
        # 20:00 WIB (+07:00) must stay on 2026-11-28, NOT shift +7h again to 2026-11-29
        self.assertEqual(AnalysisService._get_local_date_str("2026-11-28T20:00:00+07:00"), "2026-11-28")
        # 18:00 UTC == 01:00 WIB next day
        self.assertEqual(AnalysisService._get_local_date_str("2026-11-28T18:00:00Z"), "2026-11-29")

    def test_create_food_record_rejects_negative_and_non_finite_values(self):
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": -100})
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": "NaN"})
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": 200, "protein": -5})
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": 200, "consumed_at": "besok"})
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": 200, "recorded_at": 12345})

    @patch("api.services.prediction_service.CoachMessageModel.find_by_session", return_value=[{"sender": "user", "message": "rahasia"}])
    @patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user")
    def test_coach_session_cache_isolated_per_user(self, mock_find_sess, _mock_msgs):
        mock_find_sess.side_effect = lambda sid, uid: {"id": sid, "user_id": "user-a", "title": "Private"} if uid == "user-a" else None
        res_a = PredictionService.get_session("user-a", "sess-1")
        self.assertEqual(res_a["session"]["title"], "Private")
        with self.assertRaises(ValueError):
            PredictionService.get_session("user-b", "sess-1")

    # ── Detection Load Image Blocks Local Filesystem Paths ──
    def test_detection_load_image_rejects_local_file_path(self):
        with self.assertRaises(ValueError):
            DetectionService.load_image(__file__)

    # ── Food Records: 0-Calorie, Filter Injection Guard, Storage Upload, Fiber ──
    @patch("api.services.analysis_service.ImageModel.create", return_value={"id": "img-1"})
    @patch("api.services.analysis_service.supabase.upload_storage", return_value="https://example.supabase.co/storage/v1/object/public/food-images/user-a/pic.jpg")
    @patch("api.services.analysis_service.FoodRecordModel.create")
    def test_create_food_record_uploads_image_to_storage_and_keeps_fiber(self, mock_create, mock_upload, mock_img_create):
        mock_create.side_effect = lambda rec: {"id": "f1", **rec}
        res = AnalysisService.create_food_record("user-a", {
            "food_name": "Salad Sayur",
            "calories": 0,
            "fiber": 6.5,
            "consumed_at": "2026-11-28T01:00:00Z",
            "image_url": _make_sample_jpeg_data_uri(),
        })
        self.assertEqual(res["calories"], 0)
        self.assertEqual(res["fiber"], 6.5)
        self.assertEqual(res["recorded_at"], "2026-11-28T01:00:00Z")
        self.assertEqual(mock_upload.call_count, 1)
        stored_path = mock_img_create.call_args[0][0]["file_path"]
        self.assertTrue(stored_path.startswith("https://"))

    @patch("api.services.analysis_service.FoodRecordModel.find_by_user", return_value=[])
    def test_list_food_records_validates_iso_dates_and_blocks_injection(self, mock_find):
        # YYYY-MM-DD range converts to exact WIB day boundaries in UTC
        AnalysisService.list_food_records("user-a", date_from="2026-11-01", date_to="2026-11-10")
        _, kwargs = mock_find.call_args
        self.assertEqual(
            kwargs["extra_params"]["and"],
            "(recorded_at.gte.2026-10-31T17:00:00Z,recorded_at.lt.2026-11-10T17:00:00Z)",
        )
        # Paginated calls pass limit/offset through without hitting default page-0 cache
        AnalysisService.list_food_records("user-a", limit=50, offset=100)
        self.assertEqual(mock_find.call_args.kwargs["limit"], 50)
        self.assertEqual(mock_find.call_args.kwargs["offset"], 100)
        with self.assertRaises(ValueError):
            AnalysisService.list_food_records("user-a", date_from="2026-11-01),or(id.neq.0")

    @patch("api.services.profile_service.UserModel.find_by_id", return_value={"daily_calorie_target": 2100})
    @patch("api.services.analysis_service.FoodRecordModel.find_by_user")
    def test_dashboard_summary_skips_images_join_and_sums_fiber(self, mock_find, _mock_user):
        mock_find.return_value = [
            {"calories": 350, "protein": 20, "carbs": 40, "fat": 10, "fiber": 5.5, "recorded_at": "2026-11-28T05:00:00Z"},
            {"calories": 200, "protein": 10, "carbs": 25, "fat": 5, "fiber": 3.0, "recorded_at": "2026-11-28T08:00:00Z"},
        ]
        summary = AnalysisService.get_dashboard_summary("user-a", "2026-11-28")
        self.assertFalse(mock_find.call_args.kwargs["include_images"])
        self.assertEqual(summary["total_fiber"], 8.5)
        self.assertEqual(summary["total_calories"], 550.0)

    @patch("api.services.profile_service.UserModel.find_by_id", return_value={"daily_calorie_target": 2000})
    @patch("api.services.analysis_service.FoodRecordModel.find_by_user")
    def test_dashboard_summary_uses_wib_window_and_rounds_floats(self, mock_find, _mock_user):
        mock_find.return_value = [
            # 01:00 WIB on 2026-11-22 (earliest day in 7-day window ending 2026-11-28)
            {"calories": 320.2, "protein": 10, "carbs": 40, "fat": 8, "fiber": 2, "recorded_at": "2026-11-21T18:00:00Z"},
            {"calories": 100.1, "protein": 0.1, "carbs": 0.2, "fat": 0.1, "fiber": 0.1, "recorded_at": "2026-11-28T05:00:00Z"},
            {"calories": 200.2, "protein": 0.2, "carbs": 0.1, "fat": 0.2, "fiber": 0.2, "recorded_at": "2026-11-28T06:00:00Z"},
        ]
        summary = AnalysisService.get_dashboard_summary("user-a", "2026-11-28")
        self.assertEqual(
            mock_find.call_args.kwargs["extra_params"]["and"],
            "(recorded_at.gte.2026-11-21T17:00:00Z,recorded_at.lt.2026-11-28T17:00:00Z)",
        )
        self.assertEqual(summary["weekly_data"][0], {"date": "2026-11-22", "calories": 320.2})
        self.assertEqual(summary["total_calories"], 300.3)
        self.assertEqual(summary["total_protein"], 0.3)

    @patch("api.services.profile_service.UserModel.find_by_id")
    @patch("api.services.analysis_service.FoodRecordModel.find_by_user", return_value=[])
    def test_dashboard_summary_falls_back_to_tdee_and_caches_profile(self, _mock_find, mock_user):
        mock_user.return_value = {
            "id": "user-a",
            "daily_calorie_target": None,
            "weight": 60,
            "height": 170,
            "age": 22,
            "gender": "male",
            "activity_level": "moderate",
            "goal": "maintain",
            "password": "secret",
        }
        summary = AnalysisService.get_dashboard_summary("user-a", "2026-11-28")
        self.assertEqual(summary["target_calories"], 2414)
        self.assertEqual(summary["target_protein"], round(2414 * 0.20 / 4))
        self.assertEqual(summary["target_carbs"], round(2414 * 0.50 / 4))
        self.assertEqual(summary["target_fat"], round(2414 * 0.30 / 9))
        self.assertEqual(summary["target_fiber"], 34)

        cached_prof = app_cache.get(app_cache.key_profile("user-a"))
        self.assertEqual(cached_prof["user_id"], "user-a")
        self.assertEqual(cached_prof["daily_calorie_target"], 2414)
        self.assertNotIn("password", cached_prof)

        # Second call for another date must reuse cached profile without hitting Supabase again
        AnalysisService.get_dashboard_summary("user-a", "2026-11-27")
        self.assertEqual(mock_user.call_count, 1)

    def test_dashboard_and_food_endpoints_block_nutritionist_with_403(self):
        self.client.force_authenticate(user=self.nutritionist)
        for method, path, payload in [
            ("get", "/api/dashboard/summary/", None),
            ("get", "/api/food/", None),
            ("post", "/api/food/create/", {"food_name": "Nasi", "calories": 200}),
            ("delete", f"/api/food/{SAMPLE_UUID}/delete/", None),
        ]:
            resp = getattr(self.client, method)(path, payload, format="json")
            self.assertEqual(resp.status_code, 403, f"Nutritionist must get 403 on {method.upper()} {path}")

    @patch("api.services.analysis_service.ImageModel.find_by_id_and_user", return_value=None)
    @patch("api.services.analysis_service.ImageModel.delete", return_value=True)
    @patch("api.services.analysis_service.FoodRecordModel.delete", return_value=True)
    @patch("api.services.analysis_service.FoodRecordModel.find_by_id_and_user")
    def test_delete_food_record_returns_404_when_missing_and_empty_204_when_deleted(
        self, mock_find, mock_del, mock_img_del, _mock_img_find
    ):
        self.client.force_authenticate(user=self.patient_a)

        mock_find.return_value = None
        missing_resp = self.client.delete(f"/api/food/{SAMPLE_UUID}/delete/")
        self.assertEqual(missing_resp.status_code, 404)
        mock_del.assert_not_called()
        mock_img_del.assert_not_called()

        mock_find.return_value = {
            "id": SAMPLE_UUID,
            "user_id": "user-a",
            "image_id": "img-99",
            "recorded_at": "2026-11-28T05:00:00Z",
        }
        ok_resp = self.client.delete(f"/api/food/{SAMPLE_UUID}/delete/")
        self.assertEqual(ok_resp.status_code, 204)
        self.assertEqual(ok_resp.content, b"")
        mock_del.assert_called_once_with(SAMPLE_UUID, "user-a")
        mock_img_del.assert_called_once_with("img-99", "user-a")

    @patch("api.services.analysis_service.FoodRecordModel.update")
    @patch("api.services.analysis_service.FoodRecordModel.find_by_id_and_user")
    def test_update_food_record_enforces_ownership_validation_and_updates(
        self, mock_find, mock_update
    ):
        # Nutritionist cannot edit patient food logs
        self.client.force_authenticate(user=self.nutritionist)
        forbid = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {"food_name": "Nasi", "calories": 250},
            format="json",
        )
        self.assertEqual(forbid.status_code, 403)

        self.client.force_authenticate(user=self.patient_a)

        # Missing / another user's record -> 404
        mock_find.return_value = None
        missing = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {"food_name": "Nasi", "calories": 250},
            format="json",
        )
        self.assertEqual(missing.status_code, 404)
        mock_update.assert_not_called()

        mock_find.return_value = {
            "id": SAMPLE_UUID,
            "user_id": "user-a",
            "food_name": "Nasi Goreng",
            "calories": 400,
            "recorded_at": "2026-11-28T05:00:00Z",
        }

        # Validation: empty name or negative calories -> 400
        bad_name = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {"food_name": "   "},
            format="json",
        )
        self.assertEqual(bad_name.status_code, 400)
        bad_cal = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {"calories": -10},
            format="json",
        )
        self.assertEqual(bad_cal.status_code, 400)
        empty_patch = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {},
            format="json",
        )
        self.assertEqual(empty_patch.status_code, 400)
        mock_update.assert_not_called()

        # Valid update -> 200 and ignores disallowed fields like user_id
        mock_update.return_value = {
            "id": SAMPLE_UUID,
            "user_id": "user-a",
            "food_name": "Nasi Goreng Spesial",
            "calories": 520.0,
            "protein": 18.5,
            "carbs": 65.0,
            "fat": 20.0,
            "fiber": 3.5,
            "sugar": 4.0,
            "recorded_at": "2026-11-28T05:00:00Z",
        }
        ok = self.client.patch(
            f"/api/food/{SAMPLE_UUID}/update/",
            {
                "food_name": "Nasi Goreng Spesial",
                "calories": 520,
                "protein": 18.5,
                "carbs": 65,
                "fat": 20,
                "fiber": 3.5,
                "sugar": 4,
                "user_id": "attacker",
            },
            format="json",
        )
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.data["food_name"], "Nasi Goreng Spesial")
        self.assertEqual(ok.data["calories"], 520.0)
        called_updates = mock_update.call_args[0][2]
        self.assertNotIn("user_id", called_updates)
        self.assertEqual(called_updates["food_name"], "Nasi Goreng Spesial")
        self.assertEqual(called_updates["calories"], 520.0)

    # ── PredictionService.chat returns full session & batch-inserts ──
    @patch("api.services.prediction_service.CoachSessionModel.update")
    @patch("api.services.prediction_service.CoachMessageModel.create_many")
    @patch("api.services.prediction_service.call_ninerouter", return_value="Halo sehat!")
    @patch("api.services.prediction_service.PredictionService._build_nutrition_context")
    @patch("api.services.prediction_service.CoachMessageModel.find_by_session", return_value=[])
    @patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user")
    def test_prediction_chat_returns_full_session_and_persists_synchronously(
        self, mock_sess, _mock_msgs, mock_nut, mock_9r, mock_create_many, mock_update
    ):
        mock_sess.return_value = {"id": "s1", "user_id": "user-a", "title": "New Consultation"}
        mock_nut.return_value = {"target_calories": 2000, "total_cal": 0, "total_protein": 0, "total_carbs": 0, "total_fat": 0}
        mock_create_many.side_effect = lambda rows: rows
        mock_update.return_value = {"id": "s1", "user_id": "user-a", "title": "Analisis nutrisi hari ini", "updated_at": "2026-11-28T00:00:00Z"}

        with patch.dict("os.environ", {"NINEROUTER_API_KEY": "nr-test", "OPENROUTER_API_KEY": ""}):
            out = PredictionService.chat("user-a", "s1", "Analisis nutrisi hari ini")

        mock_9r.assert_called_once()
        self.assertEqual(out["session"]["title"], "Analisis nutrisi hari ini")
        self.assertIn("updated_at", out["session"])
        self.assertEqual(mock_create_many.call_count, 1)
        batch_rows = mock_create_many.call_args[0][0]
        self.assertEqual(len(batch_rows), 2)
        # PostgREST batch INSERT rejects rows with mismatched key sets
        self.assertEqual(set(batch_rows[0].keys()), set(batch_rows[1].keys()))
        # User prompt must always have a strictly earlier timestamp than the AI reply
        self.assertLess(batch_rows[0]["sent_at"], batch_rows[1]["sent_at"])

    @patch("api.services.prediction_service.CoachSessionModel.update")
    @patch("api.services.prediction_service.CoachMessageModel.create_many")
    @patch("api.services.prediction_service.call_openrouter")
    @patch("api.services.prediction_service.call_ninerouter", return_value="Halo dari 9Router!")
    @patch("api.services.prediction_service.PredictionService._build_nutrition_context")
    @patch("api.services.prediction_service.CoachMessageModel.find_by_session", return_value=[])
    @patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user")
    def test_prediction_chat_prioritizes_9router_over_openrouter(
        self, mock_sess, _mock_msgs, mock_nut, mock_9r, mock_or, mock_create_many, mock_update
    ):
        mock_sess.return_value = {"id": "s1", "user_id": "user-a", "title": "Sesi NutriCoach"}
        mock_nut.return_value = {"target_calories": 2000, "total_cal": 0, "total_protein": 0, "total_carbs": 0, "total_fat": 0}
        mock_create_many.side_effect = lambda rows: rows
        mock_update.return_value = {"id": "s1", "user_id": "user-a", "title": "Menu sehat", "updated_at": "2026-11-28T00:00:00Z"}

        with patch.dict("os.environ", {"NINEROUTER_API_KEY": "nr-test", "OPENROUTER_API_KEY": "or-test"}):
            out = PredictionService.chat("user-a", "s1", "Menu sehat")

        mock_9r.assert_called_once()
        mock_or.assert_not_called()
        self.assertEqual(mock_update.call_args[0][1]["title"], "Menu sehat")
        self.assertIn("Halo dari 9Router!", out["reply"])

    @patch("api.services.detection_nutrition.call_openrouter")
    @patch("api.services.detection_nutrition.call_ninerouter")
    def test_detection_nutrition_prioritizes_9router_for_portion_and_fallback(
        self, mock_9r, mock_or
    ):
        from api.services.detection_nutrition import estimate_portion_and_extras, get_nutrition_from_ai

        mock_9r.side_effect = [
            '{"portion_grams": 220, "fiber_per_100g": 1.2, "sugar_per_100g": 0.8}',
            '{"food_name": "Bakso", "food_portion": {"serving_size": 1, "serving_unit": "porsi"}, "food_nutrition": {"calories": 320, "protein": 18, "carbs": 24, "fat": 15, "fiber": 2, "sugar": 1}}',
        ]
        img = Image.new("RGB", (32, 32), color=(200, 100, 50))
        with patch.dict("os.environ", {"NINEROUTER_API_KEY": "nr-test", "OPENROUTER_API_KEY": "or-test"}):
            portion = estimate_portion_and_extras("Bakso", img)
            nutrition = get_nutrition_from_ai("Bakso")

        self.assertEqual(portion["portion_grams"], 220.0)
        self.assertIsNotNone(mock_9r.call_args_list[0].kwargs.get("image_bytes"))
        self.assertEqual(nutrition["source"], "ai_9router")
        self.assertEqual(nutrition["calories"], 320.0)
        mock_or.assert_not_called()

    def test_ai_router_multimodal_falls_back_to_text_only(self):
        import requests as req_mod
        from unittest.mock import MagicMock
        from api.services.ai_router import call_openai_chat

        ok_resp = MagicMock()
        ok_resp.raise_for_status.return_value = None
        ok_resp.json.return_value = {"choices": [{"message": {"content": '{"portion_grams": 150}'}}]}

        mock_session = MagicMock()
        mock_session.post.side_effect = [req_mod.HTTPError("vision unsupported"), ok_resp]

        with patch("api.services.ai_router._get_session", return_value=mock_session):
            out = call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "nr-test",
                "jimamet-ai",
                [{"role": "user", "content": "Estimasi porsi"}],
                image_bytes=b"fake-jpeg",
            )

        self.assertEqual(out, '{"portion_grams": 150}')
        self.assertEqual(mock_session.post.call_count, 2)
        self.assertFalse(mock_session.post.call_args_list[0].kwargs["json"]["stream"])
        self.assertIsInstance(mock_session.post.call_args_list[0].kwargs["json"]["messages"][0]["content"], list)
        self.assertIsInstance(mock_session.post.call_args_list[1].kwargs["json"]["messages"][0]["content"], str)

    def test_ai_router_retries_without_reasoning_effort_on_400(self):
        import requests as req_mod
        from unittest.mock import MagicMock
        from api.services.ai_router import call_openai_chat

        bad_resp = MagicMock(status_code=400)
        err_400 = req_mod.HTTPError("unsupported reasoning_effort", response=bad_resp)
        ok_resp = MagicMock()
        ok_resp.raise_for_status.return_value = None
        ok_resp.json.return_value = {"choices": [{"message": {"content": "Halo cepat!"}}]}

        mock_session = MagicMock()
        mock_session.post.side_effect = [err_400, ok_resp]

        with patch("api.services.ai_router._get_session", return_value=mock_session):
            out = call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "nr-test",
                "jimamet-ai",
                [{"role": "user", "content": "Halo"}],
                reasoning_effort="minimal",
            )

        self.assertEqual(out, "Halo cepat!")
        self.assertEqual(mock_session.post.call_args_list[0].kwargs["json"]["reasoning_effort"], "minimal")
        self.assertNotIn("reasoning_effort", mock_session.post.call_args_list[1].kwargs["json"])

    def test_ai_router_retries_on_length_truncation_and_discards_stub(self):
        from unittest.mock import MagicMock
        from api.services.ai_router import call_openai_chat

        trunc_resp = MagicMock()
        trunc_resp.raise_for_status.return_value = None
        trunc_resp.json.return_value = {
            "choices": [{"finish_reason": "length", "message": {"content": "Halo"}}]
        }
        full_resp = MagicMock()
        full_resp.raise_for_status.return_value = None
        full_resp.json.return_value = {
            "choices": [{"finish_reason": "stop", "message": {"content": "Kalori Anda hari ini 650 dari target 2400 kkal."}}]
        }

        mock_session = MagicMock()
        mock_session.post.side_effect = [trunc_resp, full_resp]
        with patch("api.services.ai_router._get_session", return_value=mock_session):
            out = call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "nr-test",
                "jimamet-ai",
                [{"role": "user", "content": "Analisis nutrisi hari ini"}],
                max_tokens=600,
                reasoning_effort="none",
                temperature=0.35,
            )

        self.assertEqual(out, "Kalori Anda hari ini 650 dari target 2400 kkal.")
        self.assertEqual(mock_session.post.call_count, 2)
        self.assertEqual(mock_session.post.call_args_list[0].kwargs["json"]["temperature"], 0.35)
        self.assertGreaterEqual(mock_session.post.call_args_list[1].kwargs["json"]["max_tokens"], 2048)

        # If retry is still severely truncated ("Halo"), discard and return None for fallback
        mock_session.post.side_effect = [trunc_resp, trunc_resp]
        with patch("api.services.ai_router._get_session", return_value=mock_session):
            dropped = call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "nr-test",
                "jimamet-ai",
                [{"role": "user", "content": "Analisis nutrisi hari ini"}],
                max_tokens=600,
            )
        self.assertIsNone(dropped)

    def test_consultation_trigger_blocks_substring_false_positives_and_catches_clinical_terms(self):
        # Ordinary & off-topic chats (including -asi / hati substrings) must NOT trigger medical referral
        for non_medical in [
            "dia besok ulang tahun, kira kira saya kasih hadiah apa ya",
            "apakah anda bisa berikan saran lain untuk mendapatkan hati si dia",
            "saya makan nasi goreng dan terima kasih rekomendasinya",
            "tolong buatkan kode python untuk aplikasi kasir",
            "rekomendasi saham dan investasi crypto yang bagus tahun ini",
            "bantu kerjakan tugas matematika integral dan sejarah",
            "film bioskop dan game mobile apa yang seru minggu ini?",
            "bagaimana prediksi cuaca dan lokasi wisata di bandung?",
            "siapa calon presiden terbaik menurut informasi politik hari ini?",
            "tolong perhatikan komunikasi dan hati-hati di jalan",
            "halo kawan",
        ]:
            self.assertFalse(
                PredictionService.detect_consultation_needed(non_medical),
                f"Should not trigger referral for: {non_medical}",
            )

        for clinical in [
            "saya punya diabetes dan gula darah tinggi",
            "saya ibu menyusui, butuh berapa kalori?",
            "apakah makanan ini aman untuk penyakit hati dan liver?",
            "saya sering nyeri dada dan sesak napas",
            "Saya ingin konsultasi dengan ahli gizi",
            "Bisa chat dengan nutritionist?",
            "Saya mau konsul gizi langsung",
            "Saya ingin tanya dokter gizi",
        ]:
            self.assertTrue(
                PredictionService.detect_consultation_needed(clinical),
                f"Should trigger referral for: {clinical}",
            )

    @patch("api.services.prediction_service.CoachSessionModel.update")
    @patch("api.services.prediction_service.CoachMessageModel.create_many")
    @patch("api.services.prediction_service.call_ninerouter", return_value="Maaf, saya hanya membantu topik gizi dan pola makan sehat. Ada pertanyaan soal nutrisi hari ini?")
    @patch("api.services.prediction_service.PredictionService._build_nutrition_context")
    @patch("api.services.prediction_service.CoachMessageModel.find_by_session", return_value=[])
    @patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user")
    def test_prediction_chat_enforces_off_topic_guardrail_in_system_prompt(
        self, mock_sess, _mock_msgs, mock_nut, mock_9r, mock_create_many, mock_update
    ):
        mock_sess.return_value = {"id": "s2", "user_id": "user-a", "title": "Sesi NutriCoach"}
        mock_nut.return_value = {"target_calories": 2000, "total_cal": 0, "total_protein": 0, "total_carbs": 0, "total_fat": 0}
        mock_create_many.side_effect = lambda rows: rows
        mock_update.return_value = {"id": "s2", "user_id": "user-a", "title": "Bantu coding", "updated_at": "2026-11-29T00:00:00Z"}

        off_topic_prompts = [
            "tolong buatkan kode python untuk aplikasi kasir",
            "rekomendasi investasi saham paling cuan minggu ini",
            "bantu saya pilih kado ulang tahun buat pacar",
            "siapa pemenang pemilu dan berita politik hari ini?",
        ]

        with patch.dict("os.environ", {"NINEROUTER_API_KEY": "nr-test"}):
            for prompt in off_topic_prompts:
                mock_9r.reset_mock()
                out = PredictionService.chat("user-a", "s2", prompt)

                sent = mock_9r.call_args[0][0]
                sys_content = sent[0]["content"]
                self.assertEqual(sent[0]["role"], "system")
                self.assertIn("RUANG LINGKUP", sys_content)
                self.assertIn("HANYA dalam Bahasa Indonesia", sys_content)
                self.assertIn("keuangan/investasi", sys_content)
                self.assertIn("pemrograman/IT", sys_content)
                self.assertIn("politik", sys_content)
                self.assertNotIn(prompt, sys_content)
                self.assertEqual(sent[-1], {"role": "user", "content": prompt})
                self.assertFalse(out["needs_consultation"])

    @patch("api.services.prediction_service.CoachSessionModel.update")
    @patch("api.services.prediction_service.CoachMessageModel.create_many")
    @patch("api.services.prediction_service.call_ninerouter", return_value="Fokus defisit kalori sehat ya!")
    @patch("api.services.prediction_service.PredictionService._build_nutrition_context")
    @patch("api.services.prediction_service.CoachMessageModel.find_by_session")
    @patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user")
    def test_prediction_chat_sends_multi_turn_history_and_goal_without_disclaimer_pollution(
        self, mock_sess, mock_msgs, mock_nut, mock_9r, mock_create_many, mock_update
    ):
        mock_sess.return_value = {"id": "s1", "user_id": "user-a", "title": "Diet sehat"}
        mock_msgs.return_value = [
            {"sender": "user", "message": "Halo kawan"},
            {
                "sender": "ai",
                "message": "Halo!\n\nRekomendasi ini berdasarkan data konsumsi dan goal kamu. Untuk kondisi kesehatan khusus, disarankan konsultasi dengan Nutritionist.",
            },
        ]
        mock_nut.return_value = {
            "target_calories": 2200,
            "total_cal": 500,
            "total_protein": 25,
            "total_carbs": 60,
            "total_fat": 15,
            "total_fiber": 6,
            "goal": "lose",
            "weight": 78,
            "height": 172,
            "meals_today": ["Nasi Goreng"],
        }
        mock_create_many.side_effect = lambda rows: rows
        mock_update.return_value = {"id": "s1", "user_id": "user-a", "title": "Diet sehat", "updated_at": "2026-11-29T00:00:00Z"}

        with patch.dict("os.environ", {"NINEROUTER_API_KEY": "nr-test"}):
            out = PredictionService.chat("user-a", "s1", "Bagaimana menu makan malam untuk diet saya?")

        sent_messages = mock_9r.call_args[0][0]
        self.assertGreaterEqual(mock_9r.call_args.kwargs["max_tokens"], 1500)
        self.assertEqual(mock_9r.call_args.kwargs["reasoning_effort"], "none")
        self.assertEqual(mock_9r.call_args.kwargs["temperature"], 0.35)
        # System prompt must hold goal, calorie delta & TDEE label, never raw user history or "(BMR)"
        self.assertEqual(sent_messages[0]["role"], "system")
        self.assertIn("Menurunkan berat badan", sent_messages[0]["content"])
        self.assertIn("Target Kalori Harian", sent_messages[0]["content"])
        self.assertIn("Kurang 1700 kkal dari target", sent_messages[0]["content"])
        self.assertNotIn("Target Kalori Harian (BMR)", sent_messages[0]["content"])
        self.assertNotIn("Halo kawan", sent_messages[0]["content"])
        # History must use proper multi-turn roles with legacy disclaimer stripped
        self.assertEqual(sent_messages[1], {"role": "user", "content": "Halo kawan"})
        self.assertEqual(sent_messages[2], {"role": "assistant", "content": "Halo!"})
        self.assertEqual(sent_messages[3]["role"], "user")
        # Saved reply must not glue redundant disclaimer text
        self.assertEqual(out["reply"], "Fokus defisit kalori sehat ya!")
        self.assertFalse(out["needs_consultation"])

        # Corrupted legacy turns ("Halo" stub / "Nak," truncated fragment) must be excluded from prompt history
        poisoned = [
            {"sender": "user", "message": "Analisis nutrisi hari ini"},
            {"sender": "ai", "message": "Halo"},
            {"sender": "user", "message": "Rekomendasi makan malam"},
            {"sender": "ai", "message": "Nak, untuk makan malam:\n- 1 porsi nasi"},
            {"sender": "user", "message": "Halo kawan"},
            {"sender": "ai", "message": "Halo!"},
        ]
        filtered_msgs = PredictionService._build_chat_prompts(mock_nut.return_value, poisoned, "Tips sarapan")
        self.assertEqual(len(filtered_msgs), 4)  # system + clean greeting pair + current user message
        self.assertEqual(filtered_msgs[1], {"role": "user", "content": "Halo kawan"})
        self.assertEqual(filtered_msgs[2], {"role": "assistant", "content": "Halo!"})
        self.assertEqual(filtered_msgs[3], {"role": "user", "content": "Tips sarapan"})

    # ── Profile Update Strips Password/Token, Validates Bounds & Invalidates Cache ──
    def test_profile_update_strips_secrets_validates_bounds_and_invalidates_cache(self):
        tdee = ProfileService.calculate_tdee({
            "weight": 60, "height": 170, "age": 22, "gender": "male", "activity_level": "moderate", "goal": "maintain"
        })
        self.assertEqual(tdee, 2414)

        with self.assertRaises(ValueError):
            ProfileService.update_profile(self.patient_a, {"weight": 9999})

        from datetime import datetime, timedelta, timezone

        today_wib = datetime.now(timezone(timedelta(hours=7))).strftime("%Y-%m-%d")
        dash_key = app_cache.key_dashboard("user-a", today_wib)
        app_cache.set(dash_key, {"target_calories": 2000}, 60)

        with patch("api.services.profile_service.UserModel.find_by_id", return_value={"id": "user-a"}), \
             patch("api.services.profile_service.UserModel.update", return_value={
                 "id": "user-a", "weight": 65, "password": "pbkdf2_secret_hash", "token": "live_token_secret"
             }):
            res = ProfileService.update_profile(self.patient_a, {"weight": 65})

        self.assertNotIn("password", res["data"])
        self.assertNotIn("token", res["data"])
        self.assertIsNone(app_cache.get(dash_key))

    def test_profile_rbac_validation_tdee_floor_and_auth_cache_invalidation(self):
        # 1. Nutritionist must be blocked with 403 on profile endpoints
        self.client.force_authenticate(user=self.nutritionist)
        self.assertEqual(self.client.get("/api/profile/").status_code, 403)
        self.assertEqual(self.client.put("/api/profile/update/", {"full_name": "Dr"}, format="json").status_code, 403)

        # 2. TDEE enforces 1200 kcal clinical floor and treats gender=None as male
        low_tdee = ProfileService.calculate_tdee({
            "weight": 10, "height": 40, "age": 140,
            "gender": "female", "activity_level": "sedentary", "goal": "lose",
        })
        self.assertEqual(low_tdee, 1200)
        none_gender_tdee = ProfileService.calculate_tdee({
            "weight": 60, "height": 170, "age": 22,
            "gender": None, "activity_level": "moderate", "goal": "maintain",
        })
        self.assertEqual(none_gender_tdee, 2414)

        # 3. Validation rejects blank full_name, booleans, fractional age, and non-finite floats
        for bad_payload in [
            {"full_name": "   "},
            {"age": True},
            {"age": 22.5},
            {"weight": float("inf")},
        ]:
            with self.assertRaises(ValueError):
                ProfileService.update_profile(self.patient_a, bad_payload)

        # 4. Missing user row raises ValueError instead of crashing on UserModel.create
        with patch("api.services.profile_service.UserModel.find_by_id", return_value=None):
            with self.assertRaises(ValueError):
                ProfileService.update_profile(self.patient_a, {"full_name": "Budi"})

        # 5. Decimal comma normalization, clearing metric, and auth_token cache invalidation
        tok = "usr_profile_cache_tok"
        app_cache.set(app_cache.key_auth_token(tok), {"id": "user-a", "full_name": "Old"}, 60)
        app_cache.set(app_cache.key_profile("user-a"), {"user_id": "user-a"}, 60)
        with patch("api.services.profile_service.UserModel.find_by_id", return_value={"id": "user-a", "age": 25}), \
             patch("api.services.profile_service.UserModel.update") as mock_update:
            mock_update.return_value = {"id": "user-a", "weight": 65.5, "age": None}
            ProfileService.update_profile(
                self.patient_a,
                {"weight": "65,5", "age": None},
                auth_token=tok,
            )

        updated_fields = mock_update.call_args[0][1]
        self.assertEqual(updated_fields["weight"], 65.5)
        self.assertIsNone(updated_fields["age"])
        self.assertIsNone(updated_fields["daily_calorie_target"])
        self.assertIsNone(app_cache.get(app_cache.key_profile("user-a")))
        self.assertIsNone(app_cache.get(app_cache.key_auth_token(tok)))

    def test_profile_zero_sentinel_normalization_and_register_shared_validation(self):
        # 1. DB sentinel 0 on age/weight/height must normalize to None on read and update
        with patch("api.services.profile_service.UserModel.find_by_id", return_value={
            "id": "user-a", "full_name": "Alice", "age": 0, "weight": 0, "height": 0, "password": "secret",
        }):
            prof = ProfileService.get_profile(self.patient_a)
        self.assertEqual(prof["user_id"], "user-a")
        self.assertIsNone(prof["age"])
        self.assertIsNone(prof["weight"])
        self.assertIsNone(prof["height"])
        self.assertNotIn("password", prof)

        with patch("api.services.profile_service.UserModel.find_by_id", return_value={"id": "user-a", "age": 0}), \
             patch("api.services.profile_service.UserModel.update", return_value={
                 "id": "user-a", "full_name": "Alice Baru", "age": 0, "weight": 0, "height": 0, "token": "tok",
             }):
            upd = ProfileService.update_profile(self.patient_a, {"full_name": "Alice Baru"})
        self.assertEqual(upd["data"]["user_id"], "user-a")
        self.assertIsNone(upd["data"]["age"])
        self.assertNotIn("token", upd["data"])

        # 2. AuthService.register reuses ProfileService validation (rejects bool, parses comma decimal)
        with patch("api.services.auth_service.UserModel.find_by_username", return_value=None), \
             patch("api.services.auth_service.supabase.select", return_value=[]), \
             patch("api.services.auth_service.UserModel.find_by_email", return_value=None):
            with self.assertRaises(ValueError):
                AuthService.register("newuser1", "new1@test.id", "StrongPass1!", extra_data={"age": True})

            with patch("api.services.auth_service.UserModel.create", return_value={"id": "new-id"}) as mock_create:
                AuthService.register("newuser2", "new2@test.id", "StrongPass1!", extra_data={"weight": "65,5"})
                self.assertEqual(mock_create.call_args[0][0]["weight"], 65.5)

    # ── Readiness Check ──
    @patch("api.controllers.auth_controller.os.path.exists", return_value=True)
    @patch("api.controllers.auth_controller.supabase.select", return_value=[{"id": SAMPLE_UUID}])
    def test_readiness_check_returns_200_when_healthy(self, _mock_sb, _mock_exists):
        resp = self.client.get("/api/ready/")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()["status"], "ready")

    # ── Scan AI: Full-Mode Default, RBAC, Parsers, Resize, Video Cleanup & Human Filter ──
    def test_detect_food_defaults_to_full_mode_enforces_size_limit_and_blocks_nutritionist(self):
        from django.core.files.uploadedfile import SimpleUploadedFile

        # Nutritionist must be blocked (403) on patient-only detection endpoints
        self.client.force_authenticate(user=self.nutritionist)
        self.assertEqual(self.client.post("/api/detect-food/", {}).status_code, 403)
        self.assertEqual(self.client.post("/api/detect-frame/", {}, format="json").status_code, 403)
        self.assertEqual(self.client.post("/api/detect-video/", {}).status_code, 403)

        # Patient upload without ?fast= must invoke full AI mode (fast_mode=False)
        self.client.force_authenticate(user=self.patient_a)
        buf = io.BytesIO()
        Image.new("RGB", (64, 64), color=(180, 120, 60)).save(buf, format="JPEG")
        upload = SimpleUploadedFile("meal.jpg", buf.getvalue(), content_type="image/jpeg")

        with patch(
            "api.controllers.detection_controller.DetectionService.detect_frame",
            return_value={"detections": [], "person_detected": True},
        ) as mock_det:
            resp = self.client.post("/api/detect-food/", {"image": upload}, format="multipart")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(mock_det.call_args.kwargs.get("fast_mode"), False)
        body = resp.json()
        self.assertEqual(body["data"], [])
        self.assertEqual(body["detections"], [])
        self.assertTrue(body["person_detected"])
        self.assertNotEqual(body["message"], "Deteksi berhasil")

        # Empty non-person detection must never report "Deteksi berhasil"
        upload_empty = SimpleUploadedFile("bottle.jpg", buf.getvalue(), content_type="image/jpeg")
        with patch(
            "api.controllers.detection_controller.DetectionService.detect_frame",
            return_value={"detections": [], "person_detected": False},
        ):
            resp_empty = self.client.post("/api/detect-food/", {"image": upload_empty}, format="multipart")
        self.assertEqual(resp_empty.status_code, 200)
        self.assertIn("tidak terdeteksi", resp_empty.json()["message"].lower())

        # Oversized base64 frame (>10MB binary / >14MB base64) must return 413
        oversized = "A" * (int(10 * 1024 * 1024 * 1.4) + 64)
        resp_big = self.client.post("/api/detect-frame/", {"frame": oversized}, format="json")
        self.assertEqual(resp_big.status_code, 413)

    def test_detection_nutrition_parsers_clamp_invalid_numbers_extract_json_and_resize_images(self):
        from api.services import detection_nutrition

        # Prose-wrapped JSON with invalid/negative/NaN numbers must parse safely and clamp
        prose_portion = 'Berikut estimasinya:\n{"portion_grams": -50, "fiber_per_100g": "NaN", "sugar_per_100g": 999}\nSemoga membantu!'
        parsed_portion = detection_nutrition.parse_portion_response(prose_portion)
        self.assertEqual(parsed_portion, {"portion_grams": 100.0, "fiber_per_100g": 0.0, "sugar_per_100g": 100.0})

        prose_ai = 'Hasil:\n{"food_name": "Nasi Goreng", "food_portion": {"serving_size": 250, "serving_unit": "g"}, "food_nutrition": {"calories": -10, "protein": 12.5, "carbs": 99999, "fat": "Infinity", "fiber": 2, "sugar": 4}}'
        parsed_ai = detection_nutrition.parse_ai_nutrition_response(prose_ai, "ai_9router")
        self.assertIsNotNone(parsed_ai)
        self.assertEqual(parsed_ai["calories"], 0.0)
        self.assertEqual(parsed_ai["protein"], 12.5)
        self.assertEqual(parsed_ai["carbs"], 5000.0)
        self.assertEqual(parsed_ai["fat"], 0.0)
        self.assertEqual(parsed_ai["serving_size"], 250.0)

        # Large PIL images must be resized to <=800px before being passed to AI providers
        huge_img = Image.new("RGB", (2400, 1600), color=(200, 150, 100))
        captured_bytes = {}

        def fake_9router(_msgs, max_tokens=None, timeout=20, image_bytes=None, reasoning_effort=None):
            captured_bytes["data"] = image_bytes
            captured_bytes["max_tokens"] = max_tokens
            return '{"portion_grams": 180, "fiber_per_100g": 3.2, "sugar_per_100g": 1.5}'

        with patch("api.services.detection_nutrition.is_ninerouter_configured", return_value=True), \
             patch("api.services.detection_nutrition.call_ninerouter", side_effect=fake_9router):
            res = detection_nutrition.estimate_portion_and_extras("nasi_goreng", pil_image=huge_img)

        self.assertEqual(res["portion_grams"], 180.0)
        self.assertEqual(captured_bytes["max_tokens"], 512)
        sent_img = Image.open(io.BytesIO(captured_bytes["data"]))
        self.assertLessEqual(max(sent_img.size), 800)

    def test_process_video_releases_capture_and_removes_temp_file_on_error(self):
        import os
        from unittest.mock import MagicMock
        import numpy as np

        created_paths = []
        fake_cap = MagicMock()
        fake_cap.isOpened.return_value = True
        fake_cap.get.side_effect = [25.0, 10, 320, 240]
        fake_cap.read.return_value = (True, np.zeros((240, 320, 3), dtype=np.uint8))

        def fake_capture(path):
            created_paths.append(path)
            return fake_cap

        class DummyUpload:
            name = "meal.mp4"
            def chunks(self):
                yield b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"
            def read(self):
                return b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"

        with patch("cv2.VideoCapture", side_effect=fake_capture), \
             patch.object(DetectionService, "detect_frame", side_effect=RuntimeError("inference boom")):
            with self.assertRaises(RuntimeError):
                DetectionService.process_video(DummyUpload())

        fake_cap.release.assert_called_once()
        self.assertEqual(len(created_paths), 1)
        self.assertFalse(os.path.exists(created_paths[0]))

    def test_human_false_positive_suppresses_face_and_high_iou_boxes(self):
        person_boxes = [[100, 50, 300, 450]]
        # Box overlapping person head area (top 45% of person box) must be suppressed
        self.assertTrue(DetectionService._is_human_false_positive([140, 70, 260, 190], person_boxes))
        # Distant food plate on table outside person box must be preserved
        self.assertFalse(DetectionService._is_human_false_positive([420, 300, 580, 440], person_boxes))

    def test_detect_frame_uses_ai_food_name_when_csv_misses(self):
        from types import SimpleNamespace
        from unittest.mock import MagicMock

        fake_box = SimpleNamespace(
            conf=[SimpleNamespace(item=lambda: 0.88)],
            cls=[SimpleNamespace(item=lambda: 0)],
            xyxy=[SimpleNamespace(tolist=lambda: [10.0, 10.0, 50.0, 50.0])],
        )
        fake_res = SimpleNamespace(boxes=[fake_box], names={0: "beshbarmak"})
        fake_model = MagicMock(return_value=[fake_res])

        with patch.object(DetectionService, "get_model", return_value=fake_model), \
             patch.object(DetectionService, "get_person_model", return_value=None), \
             patch(
                 "api.services.detection_nutrition.get_nutrition_data",
                 return_value={"calories": 420.0, "source": "ai_9router", "ai_food_name": "Beshbarmak Daging"},
             ):
            out = DetectionService.detect_frame(Image.new("RGB", (100, 100)), fast_mode=False)

        self.assertEqual(out["detections"][0]["food_name"], "Beshbarmak Daging")

    # ── NutriCoach & Consultation Regression Guards ──
    def test_coach_session_title_null_chat_404_pagination_and_cache_invalidation(self):
        self.client.force_authenticate(user=self.patient_a)

        with patch("api.services.prediction_service.CoachSessionModel.create", side_effect=lambda row: {"id": SAMPLE_UUID, **row}) as mock_create:
            resp = self.client.post("/api/coach/sessions/create/", {"title": None}, format="json")
        self.assertEqual(resp.status_code, 201)
        self.assertEqual(mock_create.call_args[0][0]["title"], "Sesi NutriCoach")

        with patch("api.services.prediction_service.CoachSessionModel.find_by_user", return_value=[]) as mock_list:
            resp_page = self.client.get("/api/coach/sessions/?limit=20&offset=40")
        self.assertEqual(resp_page.status_code, 200)
        self.assertEqual(mock_list.call_args.kwargs, {"limit": 20, "offset": 40})

        with patch("api.services.prediction_service.CoachSessionModel.find_by_id_and_user", return_value=None):
            resp_404 = self.client.post(f"/api/coach/sessions/{SAMPLE_UUID}/chat/", {"message": "Halo"}, format="json")
        self.assertEqual(resp_404.status_code, 404)

    def test_consultation_service_validates_notes_and_invalidates_cache_after_write(self):
        with patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value={"id": "c1", "user_id": "user-a"}):
            with self.assertRaises(ValueError):
                ConsultationService.update_consultation("c1", {"nutritionist_notes": 12345}, self.nutritionist)
            with self.assertRaises(ValueError):
                ConsultationService.update_consultation("c1", {"nutritionist_notes": "x" * 5001}, self.nutritionist)

        # Cache must NOT be invalidated before DB write succeeds
        app_cache.set(app_cache.key_consultations_list(), [{"id": "old"}], 30)
        app_cache.set(app_cache.key_user_consultations("user-a"), [{"id": "old"}], 30)
        with patch("api.services.consultation_service.ConsultationModel.create", side_effect=RuntimeError("db down")):
            with self.assertRaises(RuntimeError):
                ConsultationService.create_consultation("user-a", "Butuh bantuan gizi")
        self.assertIsNotNone(app_cache.get(app_cache.key_consultations_list()))

        with patch("api.services.consultation_service.ConsultationModel.create", side_effect=lambda row: {"id": "c2", **row}):
            ConsultationService.create_consultation("user-a", "Butuh bantuan gizi")
        self.assertIsNone(app_cache.get(app_cache.key_consultations_list()))
        self.assertIsNone(app_cache.get(app_cache.key_user_consultations("user-a")))

    def test_open_consultations_never_dropped_and_nutritionist_login_surfaces_db_outage(self):
        from api.models import ConsultationModel

        with patch(
            "api.models.consultation_model.supabase.select",
            side_effect=[
                [{"id": "open-old", "status": "pending", "created_at": "2026-11-01T00:00:00Z"}],
                [{"id": "done-new", "status": "completed", "created_at": "2026-11-30T00:00:00Z"}],
            ],
        ) as mock_sel:
            rows = ConsultationModel.find_all()
            self.assertEqual([r["id"] for r in rows], ["done-new", "open-old"])
            self.assertEqual(mock_sel.call_args_list[0][0][1]["status"], "in.(pending,active)")
            self.assertEqual(mock_sel.call_args_list[1][0][1]["status"], "in.(completed,cancelled)")

        with patch("api.services.auth_service.supabase.select", side_effect=RuntimeError("Supabase down")):
            resp = self.client.post("/api/auth/login/", {"username": "drsarah", "password": "pw"}, format="json")
        self.assertEqual(resp.status_code, 500)

    def test_audit_hardening_proxy_throttle_unsigned_tokens_revocation_isolation_and_image_caps(self):
        from django.core.cache import cache
        from django.test import override_settings
        from api.services.analysis_service import _store_food_image
        from api.supabase_auth import sign_user_token

        # 1. Spoofed X-Forwarded-For must NOT bypass LoginRateThrottle when DEBUG=False
        with override_settings(DEBUG=False, TRUSTED_PROXY_SECRET="s3cr3t"):
            with patch("api.services.auth_service.AuthService.login", side_effect=ValueError("Salah")):
                statuses = [
                    self.client.post(
                        "/api/auth/login/",
                        {"username": f"user{i}", "password": "wrong"},
                        format="json",
                        HTTP_X_FORWARDED_FOR=f"203.0.113.{i}",
                    ).status_code
                    for i in range(11)
                ]
            self.assertEqual(statuses[:10], [401] * 10)
            self.assertEqual(statuses[10], 429)

            # Trusted proxy secret honors forwarded client IPs without cross-user lockout,
            # while per-account throttle still blocks distributed brute force against one username
            cache.clear()
            with patch("api.services.auth_service.AuthService.login", side_effect=ValueError("Salah")):
                per_account_statuses = [
                    self.client.post(
                        "/api/auth/login/",
                        {"username": "drsarah", "password": "wrong"},
                        format="json",
                        HTTP_X_FORWARDED_FOR=f"198.51.100.{i}",
                        HTTP_X_PROXY_SECRET="s3cr3t",
                    ).status_code
                    for i in range(16)
                ]
            self.assertEqual(per_account_statuses[:15], [401] * 15)
            self.assertEqual(per_account_statuses[15], 429)

        # 7. Unsigned/random token must be rejected with 401 without querying Supabase
        with patch("api.supabase_auth.supabase.select") as mock_supa:
            resp_bad = self.client.get("/api/profile/", HTTP_AUTHORIZATION="Token random-unsigned-token-xyz")
        self.assertEqual(resp_bad.status_code, 401)
        mock_supa.assert_not_called()

        # 8. Revoked tokens live in dedicated cache and survive default cache clears/evictions
        tok = sign_user_token("user-a")
        self.assertEqual(verify_user_token(tok), "user-a")
        AuthService.logout(self.patient_a, tok)
        cache.clear()
        self.assertIsNone(verify_user_token(tok))

        # 9. Image decompression bomb and oversized base64 data URI must fail with ValueError
        with patch("PIL.Image.open", side_effect=Image.DecompressionBombError("too many pixels")):
            with self.assertRaises(ValueError):
                DetectionService.load_image(b"\x89PNG\r\n\x1a\nfake")
            with self.assertRaises(ValueError):
                _store_food_image("user-a", _make_sample_jpeg_data_uri())

        oversized_uri = "data:image/jpeg;base64," + ("A" * 14_000_001)
        with self.assertRaises(ValueError):
            _store_food_image("user-a", oversized_uri)

    def test_audit_scale_ai_timeout_uuid_ownership_counts_storage_and_password_policy(self):
        import requests as req_mod
        from unittest.mock import MagicMock
        from api.models.validated_food_model import ValidatedFoodModel
        from api.services.ai_router import call_openai_chat
        from api.services.analysis_service import _store_food_image

        # 11. Multimodal timeout must short-circuit without retrying text-only on the same dead gateway
        mock_session = MagicMock()
        mock_session.post.side_effect = req_mod.Timeout("gateway stalled")
        with patch("api.services.ai_router._get_session", return_value=mock_session):
            self.assertIsNone(
                call_openai_chat(
                    "http://127.0.0.1:20128/v1",
                    "nr-test",
                    "jimamet-ai",
                    [{"role": "user", "content": "Estimasi"}],
                    image_bytes=b"img",
                )
            )
        self.assertEqual(mock_session.post.call_count, 1)

        # 12. UUID ownership survives doctor name rename and blocks another doctor with the same name
        renamed_doc1 = AhliGiziUser({"id": "doc-1", "username": "drsarah", "full_name": "Dr. Sarah, M.Gizi"})
        same_name_doc2 = AhliGiziUser({"id": "doc-2", "username": "drsarah2", "full_name": "Dr. Sarah"})
        owned_row = {
            "id": "c-uuid",
            "user_id": "user-a",
            "status": "pending",
            "handled_by": "Dr. Sarah",
            "handled_by_id": "doc-1",
        }
        with (
            patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=owned_row),
            patch(
                "api.services.consultation_service.ConsultationModel.update_if_owned",
                side_effect=lambda cid, p, **_kw: {**owned_row, **p},
            ),
        ):
            updated = ConsultationService.update_consultation("c-uuid", {"nutritionist_notes": "Tetap aman"}, renamed_doc1)
            self.assertEqual(updated["nutritionist_notes"], "Tetap aman")
            with self.assertRaises(PermissionError):
                ConsultationService.update_consultation("c-uuid", {"nutritionist_notes": "Dibajak"}, same_name_doc2)

        # 13. count_by_status uses exact HEAD counts (past 1000 rows) and fast camera cache expires by TTL
        orig_fb = ValidatedFoodModel._use_sqlite_fallback
        try:
            ValidatedFoodModel._use_sqlite_fallback = False
            with (
                patch("api.models.validated_food_model.settings.SUPABASE_REST_URL", "https://example.supabase.co/rest/v1"),
                patch("api.models.validated_food_model.settings.SUPABASE_KEY", "k"),
                patch("api.models.validated_food_model.supabase.count", side_effect=[12, 1450, 3]) as mock_cnt,
            ):
                counts = ValidatedFoodModel.count_by_status()
            self.assertEqual(counts, {"pending": 12, "approved": 1450, "rejected": 3})
            self.assertEqual(mock_cnt.call_count, 3)
        finally:
            ValidatedFoodModel._use_sqlite_fallback = orig_fb

        import time
        DetectionService.clear_fast_cache()
        DetectionService._fast_nutrition_cache["uji_ttl"] = (
            time.monotonic() - DetectionService._FAST_CACHE_TTL_SEC - 1.0,
            {"calories": 1.0, "source": "stale"},
        )
        with (
            patch("api.services.food_catalog_service.FoodCatalogService.find_approved_match", return_value=None),
            patch("api.services.nutrition_retrieval_service.NutritionRetrievalService.retrieve", return_value=None),
        ):
            fresh = DetectionService.get_fast_nutrition("uji_ttl")
        self.assertEqual(fresh["source"], "unmatched")

        # 14. External image URLs rejected; deleting food record cleans Supabase Storage object
        with patch("api.services.analysis_service.supabase.base_url", "https://example.supabase.co"):
            with self.assertRaises(ValueError):
                _store_food_image("user-a", "https://evil.example/tracker.png")
            own_url = "https://example.supabase.co/storage/v1/object/public/food-images/user-a/pic.jpg"
            self.assertEqual(_store_food_image("user-a", own_url), own_url)

            with (
                patch(
                    "api.services.analysis_service.FoodRecordModel.find_by_id_and_user",
                    return_value={"id": "r1", "image_id": "img-1", "recorded_at": "2026-11-30T10:00:00Z"},
                ),
                patch("api.services.analysis_service.FoodRecordModel.delete", return_value=True),
                patch(
                    "api.services.analysis_service.ImageModel.find_by_id_and_user",
                    return_value={"id": "img-1", "file_path": own_url},
                ),
                patch("api.services.analysis_service.ImageModel.delete", return_value=True),
                patch("api.services.analysis_service.ImageModel.has_path_for_user", return_value=False),
                patch("api.services.analysis_service.supabase.delete_storage", return_value=True) as mock_del_store,
            ):
                AnalysisService.delete_food_record("user-a", "r1")
            mock_del_store.assert_called_once_with("food-images", "user-a/pic.jpg")

        # 16. Common & user-similar passwords rejected on register (must raise ValueError, not AttributeError on _meta)
        with self.assertRaises(ValueError):
            AuthService.register("alice_ok", "alice@test.id", "password")
        with self.assertRaises(ValueError):
            AuthService.register("memet", "memet@gmail.com", "memet1234", full_name="memet")

        with (
            patch("api.services.auth_service.supabase.select", return_value=[]),
            patch("api.services.auth_service.UserModel.find_by_username", return_value=None),
            patch("api.services.auth_service.verify_password", return_value=False) as mock_verify,
        ):
            with self.assertRaises(ValueError):
                AuthService.login("nobody_exists", "SomePass1!")
        mock_verify.assert_called_once()

    def test_vps_readiness_validated_foods_and_mobile_proxy_throttle(self):
        from django.test import override_settings
        from rest_framework.settings import api_settings
        from rest_framework.test import APIRequestFactory
        from api.throttles import TrustedAnonRateThrottle

        # 1. Behind Nginx (NUM_PROXIES=1) with TRUSTED_PROXY_SECRET set:
        #    - Next.js proxy with valid secret uses forwarded client IP
        #    - Mobile client without secret uses DRF NUM_PROXIES rightmost IP (not 127.0.0.1 and not spoofed left IP)
        #    - With NUM_PROXIES=0 and no secret, XFF is never trusted
        rf = APIRequestFactory()
        throttle = TrustedAnonRateThrottle()
        with override_settings(TRUSTED_PROXY_SECRET="s3cr3t"):
            with patch.object(api_settings, "NUM_PROXIES", 1):
                req_web = rf.post(
                    "/api/auth/login/",
                    REMOTE_ADDR="127.0.0.1",
                    HTTP_X_PROXY_SECRET="s3cr3t",
                    HTTP_X_FORWARDED_FOR="198.51.100.99, 203.0.113.10",
                )
                self.assertEqual(throttle.get_ident(req_web), "203.0.113.10")

                req_mobile = rf.post(
                    "/api/auth/login/",
                    REMOTE_ADDR="127.0.0.1",
                    HTTP_X_FORWARDED_FOR="198.51.100.99, 198.51.100.7",
                )
                self.assertEqual(throttle.get_ident(req_mobile), "198.51.100.7")

            with patch.object(api_settings, "NUM_PROXIES", 0):
                req_direct = rf.post(
                    "/api/auth/login/",
                    REMOTE_ADDR="127.0.0.1",
                    HTTP_X_FORWARDED_FOR="198.51.100.99",
                )
                self.assertEqual(throttle.get_ident(req_direct), "127.0.0.1")

        # 2. Readiness endpoint surfaces validated_foods_cloud without breaking ready status on missing table
        def fake_select(table, _params):
            if table == "validated_foods":
                raise RuntimeError("404 relation does not exist")
            return [{"id": SAMPLE_UUID}]

        with (
            patch("api.controllers.auth_controller.os.path.exists", return_value=True),
            patch("api.controllers.auth_controller.supabase.select", side_effect=fake_select),
        ):
            resp = self.client.get("/api/ready/")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["status"], "ready")
        self.assertEqual(body["db_mode"], "rest")
        self.assertTrue(body["checks"]["supabase"])
        self.assertFalse(body["checks"]["validated_foods_cloud"])

        # 3. PyTorch CPU thread cap helper applies TORCH_NUM_THREADS once (CI-safe without torch installed)
        from unittest.mock import MagicMock

        orig_configured = DetectionService._torch_configured
        fake_torch = MagicMock()
        try:
            DetectionService._torch_configured = False
            with (
                patch.dict("os.environ", {"TORCH_NUM_THREADS": "2"}),
                patch.dict("sys.modules", {"torch": fake_torch}),
            ):
                DetectionService._configure_torch_threads()
                DetectionService._configure_torch_threads()
            fake_torch.set_num_threads.assert_called_once_with(2)
        finally:
            DetectionService._torch_configured = orig_configured

    def test_redis_db_isolation_and_direct_postgres_engine(self):
        from contextlib import contextmanager
        from datetime import datetime, timezone
        from decimal import Decimal
        from unittest.mock import MagicMock
        from uuid import UUID

        from psycopg import sql as pg_sql

        from config.settings import _redis_url_for_db
        from api.supabase_client import (
            SupabaseClient,
            _build_count_sql,
            _build_delete_sql,
            _build_insert_sql,
            _build_select_sql,
            _build_update_sql,
            _normalize_row,
        )

        # 1. Redis DB isolation preserves auth, TLS query params, and unix socket path
        self.assertEqual(_redis_url_for_db("redis://127.0.0.1:6379/0", 0), "redis://127.0.0.1:6379/0")
        self.assertEqual(_redis_url_for_db("redis://127.0.0.1:6379/0", 1), "redis://127.0.0.1:6379/1")
        self.assertEqual(
            _redis_url_for_db("rediss://:pw@cache.example:6380/0?ssl_cert_reqs=required", 2),
            "rediss://:pw@cache.example:6380/2?ssl_cert_reqs=required",
        )
        self.assertEqual(
            _redis_url_for_db("unix:///var/run/redis/redis.sock?db=0", 2),
            "unix:///var/run/redis/redis.sock?db=2",
        )

        # 2. Direct Postgres SQL builders: joins, filters, atomic claim, and SQLi guards
        q_cons, v_cons = _build_select_sql(
            pg_sql,
            "consultations",
            {
                "select": "*,users(full_name,email)",
                "status": "in.(completed,cancelled)",
                "order": "created_at.desc",
                "limit": "50",
            },
        )
        s_cons = q_cons.as_string()
        self.assertIn('LEFT JOIN public."users" AS "j0" ON t."user_id" = "j0"."id"', s_cons)
        self.assertIn("jsonb_build_object('full_name', \"j0\".\"full_name\", 'email', \"j0\".\"email\")", s_cons)
        self.assertIn('t."status" IN (%s, %s)', s_cons)
        self.assertIn('ORDER BY t."created_at" DESC', s_cons)
        self.assertEqual(v_cons, ["completed", "cancelled", 50])

        q_food, v_food = _build_select_sql(
            pg_sql,
            "food_records",
            {
                "user_id": f"eq.{SAMPLE_UUID}",
                "select": "*,images(file_path)",
                "and": "(recorded_at.gte.2026-11-01T00:00:00Z,recorded_at.lt.2026-11-02T00:00:00Z)",
                "order": "recorded_at.desc",
                "limit": "20",
                "offset": "5",
            },
        )
        s_food = q_food.as_string()
        self.assertIn('LEFT JOIN public."images" AS "j0" ON t."image_id" = "j0"."id"', s_food)
        self.assertIn('(t."recorded_at" >= %s AND t."recorded_at" < %s)', s_food)
        self.assertEqual(v_food, [SAMPLE_UUID, "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", 20, 5])

        q_claim, v_claim = _build_update_sql(
            pg_sql,
            "consultations",
            {"handled_by": "Dr. Sari"},
            params={"id": f"eq.{SAMPLE_UUID}", "or": "(handled_by.is.null,handled_by.eq.)"},
        )
        s_claim = q_claim.as_string()
        self.assertIn('SET "handled_by" = %s', s_claim)
        self.assertIn('(t."handled_by" IS NULL OR t."handled_by" = %s)', s_claim)
        self.assertEqual(v_claim, ["Dr. Sari", SAMPLE_UUID, ""])

        q_cnt, v_cnt = _build_count_sql(pg_sql, "validated_foods", {"status": "eq.pending"})
        self.assertIn('SELECT COUNT(*) AS cnt FROM public."validated_foods"', q_cnt.as_string())
        self.assertEqual(v_cnt, ["pending"])

        q_ins, v_ins = _build_insert_sql(
            pg_sql,
            "coach_messages",
            [
                {"session_id": SAMPLE_UUID, "sender": "user", "message": "hi"},
                {"session_id": SAMPLE_UUID, "sender": "ai", "message": "halo"},
            ],
        )
        self.assertIn("VALUES (%s, %s, %s), (%s, %s, %s) RETURNING *", q_ins.as_string())
        self.assertEqual(len(v_ins), 6)

        with self.assertRaises(ValueError):
            _build_select_sql(pg_sql, "pg_shadow", {})
        with self.assertRaises(ValueError):
            _build_select_sql(pg_sql, "users", {"id; DROP TABLE users": "eq.1"})
        with self.assertRaises(ValueError):
            _build_update_sql(pg_sql, "users", {"full_name": "x"}, params={})
        with self.assertRaises(ValueError):
            _build_delete_sql(pg_sql, "users", {})

        # 3. Row normalization matches PostgREST JSON shapes
        norm = _normalize_row(
            {
                "id": UUID(SAMPLE_UUID),
                "calories": Decimal("325.5"),
                "recorded_at": datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc),
                "users": {"full_name": "Sari"},
            }
        )
        self.assertEqual(norm["id"], SAMPLE_UUID)
        self.assertEqual(norm["calories"], 325.5)
        self.assertEqual(norm["recorded_at"], "2026-12-01T12:00:00Z")
        self.assertEqual(norm["users"], {"full_name": "Sari"})

        # 4. Transaction Pooler enforces prepare_threshold=None & sslmode=require; transaction() reuses 1 conn
        pool_calls = {}
        fake_conn = MagicMock()
        tx_depth = {"opens": 0}

        @contextmanager
        def _fake_tx():
            tx_depth["opens"] += 1
            yield

        fake_conn.transaction.side_effect = _fake_tx
        fake_conn.execute.return_value.fetchone.return_value = {"id": UUID(SAMPLE_UUID)}

        class _FakePool:
            def __init__(self, **kwargs):
                pool_calls.update(kwargs)

            @contextmanager
            def connection(self):
                yield fake_conn

            def close(self):
                pass

        pg_client = SupabaseClient(
            database_url="postgresql://postgres.ref:pw@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres"
        )
        with patch("psycopg_pool.ConnectionPool", _FakePool):
            with pg_client.transaction():
                with pg_client.transaction():
                    row = pg_client.insert("users", {"username": "uji"})
            self.assertEqual(row["id"], SAMPLE_UUID)
            self.assertIsNone(getattr(pg_client._local, "tx_conn", None))
            self.assertEqual(tx_depth["opens"], 2)
            self.assertIsNone(pool_calls["kwargs"]["prepare_threshold"])
            self.assertEqual(pool_calls["kwargs"]["sslmode"], "require")
            pg_client.close()

        # 5. delete_storage strips session Content-Type so Supabase Storage Fastify accepts empty-body DELETE
        storage_client = SupabaseClient(database_url="")
        storage_client.base_url = "https://example.supabase.co"
        storage_client.api_key = "sb_secret_test"
        fake_resp = MagicMock(ok=True, status_code=200)
        with patch.object(storage_client._session, "delete", return_value=fake_resp) as mock_del:
            self.assertTrue(storage_client.delete_storage("food-images", "u1/test.jpg"))
        self.assertEqual(mock_del.call_args.kwargs["headers"], {"Content-Type": None})

    @patch("api.services.consultation_service.ConsultationModel.create")
    def test_security_kategori_a_throttle_isolation_and_auth_ip_limits(self, mock_create):
        from django.core.cache import cache
        from rest_framework.test import APIRequestFactory
        from rest_framework.throttling import UserRateThrottle
        from api.supabase_auth import sign_user_token
        from api.throttles import TrustedAnonRateThrottle

        # 1. SupabaseUser and AhliGiziUser expose non-None pk matching id (no shared throttle_*_None bucket)
        self.assertEqual(self.patient_a.pk, "user-a")
        self.assertEqual(self.patient_b.pk, "user-b")
        self.assertEqual(self.nutritionist.pk, "doc-1")

        rf = APIRequestFactory()
        ut = UserRateThrottle()
        anon_t = TrustedAnonRateThrottle()
        req_a = rf.get("/api/profile/")
        req_a.user = self.patient_a
        req_b = rf.get("/api/profile/")
        req_b.user = self.patient_b
        req_doc = rf.get("/api/consultations/")
        req_doc.user = self.nutritionist

        key_a = ut.get_cache_key(req_a, None)
        key_b = ut.get_cache_key(req_b, None)
        key_doc = ut.get_cache_key(req_doc, None)
        self.assertEqual(len({key_a, key_b, key_doc}), 3)
        self.assertNotIn("None", key_a)
        self.assertIn("user-a", key_a)
        self.assertIn("doc-1", key_doc)
        # Default TrustedAnonRateThrottle must still skip authenticated users (no shared NAT 120/min cap)
        self.assertIsNone(anon_t.get_cache_key(req_a, None))

        # 2. Exhausting ConsultationCreateRateThrottle as patient_a must NOT throttle patient_b
        mock_create.side_effect = lambda row: {"id": SAMPLE_UUID, **row}
        self.client.force_authenticate(user=self.patient_a)
        statuses_a = [
            self.client.post("/api/consultations/create/", {"coach_message": "Halo"}, format="json").status_code
            for _ in range(11)
        ]
        self.assertEqual(statuses_a[:10], [201] * 10)
        self.assertEqual(statuses_a[10], 429)

        self.client.force_authenticate(user=self.patient_b)
        resp_b = self.client.post("/api/consultations/create/", {"coach_message": "Halo B"}, format="json")
        self.assertEqual(resp_b.status_code, 201)

        # 3. Valid or garbage Authorization header cannot bypass RegisterRateThrottle or LoginRateThrottle
        anon_client = APIClient()
        cache.clear()
        valid_tok = sign_user_token("user-a")
        fake_reg = {
            "token": "usr_new",
            "user_id": "u-new",
            "username": "u_new",
            "email": "u@test.id",
            "full_name": "U",
        }
        with (
            patch("api.services.auth_service.AuthService.register", return_value=fake_reg),
            patch("api.supabase_auth.supabase.select") as mock_auth_db,
        ):
            reg_statuses = [
                anon_client.post(
                    "/api/auth/register/",
                    {"username": f"newuser{i}", "email": f"u{i}@test.id", "password": "StrongPass1!"},
                    format="json",
                    HTTP_AUTHORIZATION=f"Token {valid_tok}",
                ).status_code
                for i in range(6)
            ]
        self.assertEqual(reg_statuses[:5], [201] * 5)
        self.assertEqual(reg_statuses[5], 429)
        mock_auth_db.assert_not_called()

        cache.clear()
        with (
            patch("api.services.auth_service.AuthService.login", side_effect=ValueError("Salah")),
            patch("api.supabase_auth.supabase.select") as mock_auth_db,
        ):
            login_statuses = [
                anon_client.post(
                    "/api/auth/login/",
                    {"username": f"target{i}", "password": "wrong"},
                    format="json",
                    HTTP_AUTHORIZATION=f"Token {valid_tok}",
                ).status_code
                for i in range(11)
            ]
        self.assertEqual(login_statuses[:10], [401] * 10)
        self.assertEqual(login_statuses[10], 429)
        mock_auth_db.assert_not_called()

        # 4. Force-authenticated caller (even bypassing authentication_classes) still hits TrustedIPRateThrottle
        cache.clear()
        self.client.force_authenticate(user=self.patient_a)
        with patch("api.services.auth_service.AuthService.login", side_effect=ValueError("Salah")):
            forced_statuses = [
                self.client.post(
                    "/api/auth/login/",
                    {"username": f"forced{i}", "password": "wrong"},
                    format="json",
                ).status_code
                for i in range(11)
            ]
        self.assertEqual(forced_statuses[:10], [401] * 10)
        self.assertEqual(forced_statuses[10], 429)

        # 5. Stale/garbage Authorization header on /api/auth/login/ does not block valid login; non-dict JSON returns 400
        cache.clear()
        with patch("api.services.auth_service.AuthService.login", return_value={"token": "usr_ok", "user": {}}):
            resp_ok = anon_client.post(
                "/api/auth/login/",
                {"username": "alice", "password": "StrongPass1!"},
                format="json",
                HTTP_AUTHORIZATION="Token garbage-expired-token",
            )
        self.assertEqual(resp_ok.status_code, 200)

        resp_bad_json = anon_client.post("/api/auth/login/", ["not", "an", "object"], format="json")
        self.assertEqual(resp_bad_json.status_code, 400)

        # 6. TrustedUserRateThrottle skips anonymous callers (no BFF REMOTE_ADDR collapse on /api/health/)
        from django.contrib.auth.models import AnonymousUser
        from django.test import override_settings
        from api.throttles import TrustedUserRateThrottle

        tut = TrustedUserRateThrottle()
        req_anon = rf.get("/api/health/")
        req_anon.user = AnonymousUser()
        self.assertIsNone(tut.get_cache_key(req_anon, None))
        self.assertIn("user-a", tut.get_cache_key(req_a, None))

        # 7. Non-ASCII X-Proxy-Secret header must not crash hmac.compare_digest with 500 TypeError
        cache.clear()
        with override_settings(DEBUG=False, TRUSTED_PROXY_SECRET="s3cr3t"):
            resp_non_ascii = anon_client.get(
                "/api/health/",
                HTTP_X_FORWARDED_FOR="203.0.113.5",
                HTTP_X_PROXY_SECRET="\xff\xfe",
            )
        self.assertEqual(resp_non_ascii.status_code, 200)

        # 8. Non-string JSON field values on register/login return 400/401 instead of 500 AttributeError/TypeError
        cache.clear()
        resp_bad_reg = anon_client.post(
            "/api/auth/register/",
            {"username": ["alice"], "email": "a@test.id", "password": "StrongPass1!"},
            format="json",
        )
        self.assertEqual(resp_bad_reg.status_code, 400)
        with (
            patch("api.services.auth_service.UserModel.find_by_username", return_value=None),
            patch("api.services.auth_service.UserModel.find_by_email", return_value=None),
            patch("api.services.auth_service.supabase.select", return_value=[]),
        ):
            resp_bad_enum = anon_client.post(
                "/api/auth/register/",
                {
                    "username": "alice_ok",
                    "email": "alice_ok@test.id",
                    "password": "StrongPass1!",
                    "activity_level": ["moderate"],
                },
                format="json",
            )
        self.assertEqual(resp_bad_enum.status_code, 400)
        resp_bad_login = anon_client.post(
            "/api/auth/login/",
            {"username": ["alice"], "password": ["secret"]},
            format="json",
        )
        self.assertEqual(resp_bad_login.status_code, 401)

    def test_security_kategori_b_storage_tenant_isolation_and_consultation_rbac(self):
        from unittest.mock import MagicMock
        from psycopg import sql as pg_sql
        from api.models.consultation_model import ConsultationModel
        from api.services.analysis_service import _store_food_image
        from api.supabase_client import SupabaseClient, _build_delete_sql

        # 1. Storage URL validation enforces strict {user_id}/{filename} prefix & blocks traversal/query/encoding
        base = "https://example.supabase.co"
        prefix = f"{base}/storage/v1/object/public/food-images/"
        with patch("api.services.analysis_service.supabase.base_url", base):
            self.assertEqual(_store_food_image("user-a", f"{prefix}user-a/pic.jpg"), f"{prefix}user-a/pic.jpg")
            for bad_url in (
                f"{prefix}user-b/pic.jpg",
                f"{prefix}user-a/../user-b/pic.jpg",
                f"{prefix}user-a/..%2fuser-b%2fpic.jpg",
                f"{prefix}user-a/pic.jpg?download=1",
                f"{prefix}user-a/pic.jpg#frag",
                f"{prefix}user-a/nested/pic.jpg",
                f"{prefix}user-a/..",
                f"{prefix}user-a/.hidden.jpg",
                "HTTPS://evil.example/a.jpg",
            ):
                with self.assertRaises(ValueError, msg=f"Should reject URL: {bad_url}"):
                    _store_food_image("user-a", bad_url)

            # Pre-existing poisoned image row must NOT trigger service_role delete_storage across tenants
            for poisoned in (f"{prefix}user-a/victim.jpg", f"{prefix}user-b/../user-a/victim.jpg"):
                with (
                    patch(
                        "api.services.analysis_service.FoodRecordModel.find_by_id_and_user",
                        return_value={"id": "r-p", "image_id": "img-p", "recorded_at": "2026-12-01T10:00:00Z"},
                    ),
                    patch("api.services.analysis_service.FoodRecordModel.delete", return_value=True),
                    patch(
                        "api.services.analysis_service.ImageModel.find_by_id_and_user",
                        return_value={"id": "img-p", "file_path": poisoned},
                    ),
                    patch("api.services.analysis_service.ImageModel.delete", return_value=True),
                    patch("api.services.analysis_service.supabase.delete_storage") as mock_del_store,
                ):
                    AnalysisService.delete_food_record("user-b", "r-p")
                mock_del_store.assert_not_called()

        # Defense-in-depth at SupabaseClient.delete_storage / upload_storage sink
        storage_client = SupabaseClient(database_url="")
        storage_client.base_url = base
        storage_client.api_key = "sb_secret_test"
        with patch.object(storage_client._session, "delete") as mock_http_del:
            for bad_path in ("../other/pic.jpg", "u1/..%2fpic.jpg", "u1/pic.jpg?x=1", "u1/pic.jpg#a", "u1\\pic.jpg"):
                self.assertFalse(storage_client.delete_storage("food-images", bad_path))
            self.assertFalse(storage_client.delete_storage("../bad-bucket", "u1/pic.jpg"))
        mock_http_del.assert_not_called()

        # 2. Non-owning nutritionist is blocked (403) from reading claimed patient details & chat, and queue redacts notes/email
        other_doc = AhliGiziUser({"id": "doc-2", "username": "drbudi", "email": "b@test.id", "full_name": "Dr. Budi"})
        claimed_row = {
            "id": SAMPLE_UUID,
            "user_id": "user-a",
            "status": "pending",
            "handled_by": "Dr. Sarah",
            "handled_by_id": "doc-1",
            "coach_message": "Rujukan diabetes",
            "nutritionist_notes": "Catatan privat Dr. Sarah",
            "users": {"full_name": "Alice", "email": "alice@private.id"},
        }
        with (
            patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=claimed_row),
            patch("api.services.coach_chat_service.ConsultationModel.find_by_id", return_value=claimed_row),
            patch("api.services.coach_chat_service.ConsultationMessageModel.find_by_consultation", return_value=[{"id": "m1"}]),
            patch("api.services.profile_service.UserModel.find_by_id", return_value={"id": "user-a", "full_name": "Alice"}),
            patch("api.services.consultation_service.FoodRecordModel.find_by_user", return_value=[]),
        ):
            self.client.force_authenticate(user=other_doc)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/patient/").status_code, 403)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/chat/").status_code, 403)

            self.client.force_authenticate(user=self.nutritionist)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/patient/").status_code, 200)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/chat/").status_code, 200)

            self.client.force_authenticate(user=self.patient_a)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/patient/").status_code, 200)
            self.assertEqual(self.client.get(f"/api/consultations/{SAMPLE_UUID}/chat/").status_code, 200)

        with patch("api.services.consultation_service.ConsultationModel.find_all", return_value=[claimed_row]):
            doc1_list = ConsultationService.list_consultations(self.nutritionist)
            doc2_list = ConsultationService.list_consultations(other_doc)
        self.assertEqual(doc1_list[0]["nutritionist_notes"], "Catatan privat Dr. Sarah")
        self.assertEqual(doc1_list[0]["email"], "alice@private.id")
        self.assertEqual(doc1_list[0]["coach_message"], "Rujukan diabetes")
        self.assertEqual(doc2_list[0]["nutritionist_notes"], "")
        self.assertEqual(doc2_list[0]["email"], "")
        self.assertEqual(doc2_list[0]["coach_message"], "")

        # 3. Unclaimed updates (notes-only, cancel, complete) MUST auto-attribute & use atomic claim_if_unclaimed
        self.assertFalse(hasattr(ConsultationModel, "update"))
        self.assertFalse(hasattr(ConsultationModel, "delete"))
        unclaimed = {"id": SAMPLE_UUID, "user_id": "user-a", "status": "pending", "handled_by": "", "handled_by_id": None}
        for payload in (
            {"nutritionist_notes": "Catatan awal"},
            {"status": "cancelled"},
            {"status": "completed", "nutritionist_notes": "Selesai langsung"},
        ):
            with (
                patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=unclaimed),
                patch("api.services.consultation_service.ConsultationModel.claim_if_unclaimed") as mock_claim,
                patch("api.services.consultation_service.ConsultationMessageModel.create", return_value={"id": "m-c"}),
            ):
                mock_claim.side_effect = lambda cid, data, **_kw: {"id": cid, **data}
                res = ConsultationService.update_consultation(SAMPLE_UUID, payload, self.nutritionist)
                self.assertEqual(res["handled_by"], "Dr. Sarah")
                self.assertEqual(res["handled_by_id"], "doc-1")
                mock_claim.assert_called_once()

                # Lost concurrent race (claim_if_unclaimed returns {}) must raise PermissionError
                mock_claim.side_effect = None
                mock_claim.return_value = {}
                with self.assertRaises(PermissionError):
                    ConsultationService.update_consultation(SAMPLE_UUID, payload, other_doc)

        # 4. Atomic delete_if_unclaimed & delete_if_owned SQL predicates + race rejection
        with (
            patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=unclaimed),
            patch("api.services.consultation_service.ConsultationModel.delete_if_unclaimed", return_value=False) as mock_del_uncl,
        ):
            with self.assertRaises(PermissionError):
                ConsultationService.delete_consultation(SAMPLE_UUID, other_doc)
            mock_del_uncl.assert_called_once_with(SAMPLE_UUID, include_handler_id=True)

        with (
            patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=claimed_row),
            patch("api.services.consultation_service.ConsultationModel.delete_if_owned", return_value=True) as mock_del_own,
        ):
            self.assertTrue(ConsultationService.delete_consultation(SAMPLE_UUID, self.patient_a))
            mock_del_own.assert_called_once_with(SAMPLE_UUID, user_id="user-a")

        # Verify SQL params generated by ConsultationModel._unclaimed_params & _build_delete_sql
        unclaimed_params = ConsultationModel._unclaimed_params(SAMPLE_UUID, include_handler_id=True)
        self.assertEqual(unclaimed_params["handled_by_id"], "is.null")
        self.assertEqual(unclaimed_params["or"], "(handled_by.is.null,handled_by.eq.)")
        del_q, del_vals = _build_delete_sql(pg_sql, "consultations", params=unclaimed_params, returning_id=True)
        rendered = del_q.as_string()
        self.assertIn('"handled_by_id" IS NULL', rendered)
        self.assertIn("RETURNING id", rendered)
        self.assertEqual(del_vals, [SAMPLE_UUID, ""])

        # 5. Bool nutrition metrics rejected; shared Storage object preserved while another record references it
        with self.assertRaises(ValueError):
            AnalysisService.create_food_record("user-a", {"food_name": "Nasi", "calories": True})
        with (
            patch("api.services.analysis_service.supabase.base_url", base),
            patch(
                "api.services.analysis_service.FoodRecordModel.find_by_id_and_user",
                return_value={"id": "r-shared", "image_id": "img-s", "recorded_at": "2026-12-01T10:00:00Z"},
            ),
            patch("api.services.analysis_service.FoodRecordModel.delete", return_value=True),
            patch(
                "api.services.analysis_service.ImageModel.find_by_id_and_user",
                return_value={"id": "img-s", "file_path": f"{prefix}user-a/shared.jpg"},
            ),
            patch("api.services.analysis_service.ImageModel.delete", return_value=True),
            patch("api.services.analysis_service.ImageModel.has_path_for_user", return_value=True),
            patch("api.services.analysis_service.supabase.delete_storage") as mock_del_shared,
        ):
            AnalysisService.delete_food_record("user-a", "r-shared")
        mock_del_shared.assert_not_called()

        # 6. FK error mentioning handled_by_id must NOT trigger legacy missing-column fallback
        with (
            patch("api.services.consultation_service.ConsultationModel.find_by_id", return_value=claimed_row),
            patch(
                "api.services.consultation_service.ConsultationModel.update_if_owned",
                side_effect=RuntimeError("Supabase UPDATE failed (23503): consultations_handled_by_id_fkey"),
            ) as mock_fk_upd,
        ):
            with self.assertRaises(RuntimeError):
                ConsultationService.update_consultation(SAMPLE_UUID, {"nutritionist_notes": "x"}, self.nutritionist)
            self.assertEqual(mock_fk_upd.call_count, 1)

        # 7. PostgREST delete_where/update_where fail closed with RuntimeError on 204/empty body
        rest_client = SupabaseClient(database_url="")
        rest_client.rest_url = f"{base}/rest/v1"
        rest_client.api_key = "sb_secret_test"
        empty_resp = MagicMock(ok=True, status_code=204, text="")
        with patch.object(rest_client._session, "delete", return_value=empty_resp):
            with self.assertRaises(RuntimeError):
                rest_client.delete_where("consultations", {"id": f"eq.{SAMPLE_UUID}"})
        with patch.object(rest_client._session, "patch", return_value=empty_resp):
            with self.assertRaises(RuntimeError):
                rest_client.update_where("consultations", {"id": f"eq.{SAMPLE_UUID}"}, {"status": "completed"})

        # 8. Non-dict JSON body on food catalog PATCH/POST & profile PATCH returns 400 (never auto-approves)
        self.client.force_authenticate(user=self.nutritionist)
        self.assertEqual(
            self.client.patch(f"/api/food/requests/{SAMPLE_UUID}/", ["not-a-dict"], format="json").status_code,
            400,
        )
        self.assertEqual(self.client.post("/api/food/requests/", ["not-a-dict"], format="json").status_code, 400)
        self.client.force_authenticate(user=self.patient_a)
        self.assertEqual(self.client.patch("/api/profile/update/", ["not-a-dict"], format="json").status_code, 400)

    def test_security_kategori_d_ai_router_frame_cap_and_video_validation(self):
        import base64
        import json
        import os
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        import numpy as np
        import requests
        from django.core.files.uploadedfile import SimpleUploadedFile
        from PIL import Image
        from api.services import ai_router, detection_nutrition, detection_service

        # 1. /api/detect-frame/ MUST force fast_mode=True even when caller sends fast=false (JSON & multipart)
        self.client.force_authenticate(user=self.patient_a)
        img_buf = io.BytesIO()
        Image.new("RGB", (64, 64), color=(120, 180, 90)).save(img_buf, format="JPEG")
        jpeg_bytes = img_buf.getvalue()
        b64_frame = "data:image/jpeg;base64," + base64.b64encode(jpeg_bytes).decode("ascii")

        with patch.object(
            DetectionService,
            "detect_frame",
            return_value={"status": "success", "detections": [], "count": 0},
        ) as mock_detect:
            raw_payload = json.dumps({"frame": b64_frame, "fast": False, "conf": True})[:-1] + ', "imgsz": 1e400}'
            resp_json = self.client.post(
                "/api/detect-frame/",
                data=raw_payload,
                content_type="application/json",
            )
            self.assertEqual(resp_json.status_code, 200)
            self.assertIs(mock_detect.call_args.kwargs["fast_mode"], True)
            self.assertEqual(mock_detect.call_args.kwargs["conf_threshold"], 0.35)
            self.assertEqual(mock_detect.call_args.kwargs["imgsz"], 384)

            upload_frame = SimpleUploadedFile("cam.jpg", jpeg_bytes, content_type="image/jpeg")
            resp_mp = self.client.post(
                "/api/detect-frame/",
                {"frame": upload_frame, "fast": "false"},
                format="multipart",
            )
            self.assertEqual(resp_mp.status_code, 200)
            self.assertIs(mock_detect.call_args.kwargs["fast_mode"], True)

        # Non-dict JSON and non-string frame return 400 instead of 500
        self.assertEqual(self.client.post("/api/detect-frame/", ["bad"], format="json").status_code, 400)
        self.assertEqual(self.client.post("/api/detect-frame/", {"frame": 12345}, format="json").status_code, 400)
        self.assertEqual(self.client.post("/api/coach/sessions/create/", ["bad"], format="json").status_code, 400)
        self.assertEqual(self.client.post(f"/api/coach/sessions/{SAMPLE_UUID}/chat/", ["bad"], format="json").status_code, 400)
        self.assertEqual(
            self.client.post(f"/api/coach/sessions/{SAMPLE_UUID}/chat/", {"message": ["bad"]}, format="json").status_code,
            400,
        )

        # 2. detect_frame(fast_mode=False) caps AI nutrition fan-out to MAX_AI_NUTRITION_LABELS_PER_FRAME (4) by confidence
        fake_boxes = [
            SimpleNamespace(
                conf=[SimpleNamespace(item=lambda c=0.50 + i * 0.05: c)],
                cls=[SimpleNamespace(item=lambda idx=i: idx)],
                xyxy=[SimpleNamespace(tolist=lambda idx=i: [idx * 10.0, 0.0, idx * 10.0 + 9.0, 9.0])],
            )
            for i in range(7)
        ]
        names = {i: f"food_{i}" for i in range(7)}
        fake_model = MagicMock(return_value=[SimpleNamespace(boxes=fake_boxes, names=names)])
        ai_called = []
        fast_called = []

        def fake_ai_nut(lbl, pil_image=None):
            ai_called.append(lbl)
            return {"calories": 100.0, "source": "ai_9router", "matched_food_name": lbl}

        def fake_fast_nut(lbl):
            fast_called.append(lbl)
            return {"calories": 50.0, "source": "csv", "matched_food_name": lbl}

        with (
            patch.object(DetectionService, "get_model", return_value=fake_model),
            patch.object(DetectionService, "get_person_model", return_value=None),
            patch("api.services.detection_nutrition.get_nutrition_data", side_effect=fake_ai_nut),
            patch.object(DetectionService, "get_fast_nutrition", side_effect=fake_fast_nut),
        ):
            out = DetectionService.detect_frame(Image.new("RGB", (100, 100)), fast_mode=False)
        self.assertEqual(out["count"], 7)
        self.assertEqual(len(ai_called), detection_service.MAX_AI_NUTRITION_LABELS_PER_FRAME)
        self.assertEqual(set(ai_called), {"food_6", "food_5", "food_4", "food_3"})
        self.assertEqual(set(fast_called), {"food_2", "food_1", "food_0"})

        # 3. AI router enforces default max_tokens=1024, caps retries at 2048, shares wall-clock deadline, max 3 POSTs
        fake_session = MagicMock()
        trunc_resp = MagicMock()
        trunc_resp.raise_for_status.return_value = None
        trunc_resp.json.return_value = {"choices": [{"finish_reason": "length", "message": {"content": "Terpotong"}}]}
        fake_session.post.return_value = trunc_resp

        # Calling with max_tokens=2048 + finish_reason="length" must NOT retry with 4096
        with patch("api.services.ai_router._get_session", return_value=fake_session):
            res_cap = ai_router.call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "k",
                "m",
                [{"role": "user", "content": "hi"}],
                max_tokens=2048,
                timeout=10,
            )
        self.assertIsNone(res_cap)
        self.assertEqual(fake_session.post.call_count, 1)
        self.assertEqual(fake_session.post.call_args.kwargs["json"]["max_tokens"], 2048)

        # Calling with max_tokens=None defaults to 1024 and shares one deadline across multimodal + text retries
        fake_session.reset_mock()
        err_400 = requests.HTTPError("400")
        err_400.response = SimpleNamespace(status_code=400)
        bad_resp = MagicMock()
        bad_resp.raise_for_status.side_effect = err_400
        ok_resp = MagicMock()
        ok_resp.raise_for_status.return_value = None
        ok_resp.json.return_value = {"choices": [{"finish_reason": "stop", "message": {"content": "Jawaban lengkap gizi."}}]}
        # Multimodal 400 (reasoning_effort) -> retry without effort hits length -> retry 2048 hits attempt cap (3 POSTs max)
        fake_session.post.side_effect = [bad_resp, trunc_resp, trunc_resp, ok_resp]
        clock = iter([100.0, 100.0, 103.0, 106.0, 109.0])
        with (
            patch("api.services.ai_router._get_session", return_value=fake_session),
            patch("api.services.ai_router.time.monotonic", side_effect=lambda: next(clock, 120.0)),
        ):
            res_budget = ai_router.call_openai_chat(
                "http://127.0.0.1:20128/v1",
                "k",
                "m",
                [{"role": "user", "content": "hi"}],
                max_tokens=None,
                timeout=10,
                image_bytes=b"img",
                reasoning_effort="none",
            )
        self.assertIsNone(res_budget)
        self.assertEqual(fake_session.post.call_count, ai_router.MAX_POST_ATTEMPTS)
        self.assertEqual(fake_session.post.call_args_list[0].kwargs["json"]["max_tokens"], ai_router.DEFAULT_MAX_TOKENS)
        self.assertLess(
            fake_session.post.call_args_list[1].kwargs["timeout"],
            fake_session.post.call_args_list[0].kwargs["timeout"],
        )

        # 4. detection_nutrition passes max_tokens=512 and skips paid OpenRouter when 9Router replied with unparseable text
        with (
            patch("api.services.detection_nutrition.is_ninerouter_configured", return_value=True),
            patch("api.services.detection_nutrition.call_ninerouter", return_value="bukan json sama sekali") as mock_9r,
            patch("api.services.detection_nutrition.call_openrouter") as mock_or,
        ):
            p_res = detection_nutrition.estimate_portion_and_extras("nasi")
            n_res = detection_nutrition.get_nutrition_from_ai("nasi")
        self.assertEqual(p_res["portion_grams"], 100)
        self.assertEqual(n_res["source"], "unavailable")
        self.assertEqual(mock_9r.call_args_list[0].kwargs["max_tokens"], 512)
        self.assertEqual(mock_9r.call_args_list[1].kwargs["max_tokens"], 512)
        mock_or.assert_not_called()
        # Bool metrics in AI JSON must not coerce to 1.0
        self.assertEqual(detection_nutrition._safe_nonneg_float(True, default=0.0), 0.0)

        # 5. Video upload blocks FFmpeg SSRF formats/magic bytes, oversized files, >4K frames, crazy FPS, & wall-clock DoS
        self.assertEqual(os.environ.get("OPENCV_FFMPEG_CAPTURE_OPTIONS"), "protocol_whitelist;file")

        class FakeUpload:
            def __init__(self, name: str, data: bytes):
                self.name = name
                self._data = data

            def chunks(self):
                yield self._data

            def read(self):
                return self._data

        with patch("cv2.VideoCapture") as mock_cv_cap:
            for bad_name, bad_bytes in (
                ("playlist.m3u8", b"#EXTM3U\nhttp://169.254.169.254/latest/meta-data/"),
                ("stream.sdp", b"v=0\nc=IN IP4 127.0.0.1"),
                ("manifest.mpd", b"<MPD></MPD>"),
                ("noext", b"\x00\x00\x00\x18ftypisom"),
                ("fake.mp4", b"#EXTM3U\nhttp://127.0.0.1/ssrf"),
                ("fake.mov", b"not-iso-bmff-header"),
                ("fake.webm", b"not-ebml-header-bytes"),
                ("empty.mp4", b""),
            ):
                with self.assertRaises(ValueError, msg=f"Should reject {bad_name}"):
                    DetectionService.process_video(FakeUpload(bad_name, bad_bytes))
        mock_cv_cap.assert_not_called()

        # Oversized chunk stream (>25 MB) is rejected before invoking OpenCV
        class OversizedUpload:
            name = "huge.mp4"

            def chunks(self):
                yield b"\x00\x00\x00\x18ftypisom" + (b"\x00" * (detection_service.MAX_VIDEO_BYTES + 1))

            def read(self):
                return b""

        with patch("cv2.VideoCapture") as mock_cv_cap:
            with self.assertRaises(ValueError):
                DetectionService.process_video(OversizedUpload())
        mock_cv_cap.assert_not_called()

        # >4K container metadata rejected; duration > max_duration_sec rejected; WebM header accepted & crazy FPS clamped
        valid_mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"
        valid_webm = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01"

        cap_8k = MagicMock()
        cap_8k.isOpened.return_value = True
        cap_8k.get.side_effect = [25.0, 25, 7680, 4320]
        with patch("cv2.VideoCapture", return_value=cap_8k):
            with self.assertRaises(ValueError):
                DetectionService.process_video(FakeUpload("8k.mp4", valid_mp4))
        cap_8k.release.assert_called_once()

        cap_long = MagicMock()
        cap_long.isOpened.return_value = True
        cap_long.get.side_effect = [30.0, 30 * 120, 640, 480]
        with patch("cv2.VideoCapture", return_value=cap_long):
            with self.assertRaises(ValueError):
                DetectionService.process_video(FakeUpload("long.mp4", valid_mp4), max_duration_sec=60.0)
        cap_long.release.assert_called_once()

        # Crazy 100000 FPS metadata clamped to 120 FPS; wall-clock cutoff stops immediately when budget=0
        cap_fps = MagicMock()
        cap_fps.isOpened.return_value = True
        cap_fps.get.side_effect = [100000.0, 5, 640, 480]
        cap_fps.read.return_value = (True, np.zeros((480, 640, 3), dtype=np.uint8))
        with (
            patch("cv2.VideoCapture", return_value=cap_fps),
            patch.object(DetectionService, "detect_frame", return_value={"detections": []}) as mock_df,
        ):
            res_webm = DetectionService.process_video(
                FakeUpload("clip.webm", valid_webm),
                max_wall_clock_sec=0.0,
            )
        self.assertEqual(res_webm["video_info"]["fps"], 120.0)
        self.assertEqual(res_webm["video_info"]["sampled_frames"], 0)
        mock_df.assert_not_called()
        cap_fps.release.assert_called_once()

        # >4K actual decoded numpy frame rejected by load_image even if container metadata lied (0x0)
        with self.assertRaises(ValueError):
            DetectionService.load_image(
                np.zeros((2161, 3840, 3), dtype=np.uint8),
                max_pixels=detection_service.MAX_VIDEO_PIXELS,
            )

    def test_security_kategori_f_deploy_templates_and_https_settings(self):
        import os
        import re
        import subprocess
        import sys
        from pathlib import Path
        from api.models.validated_food_model import ValidatedFoodModel

        repo_root = Path(__file__).resolve().parents[3]
        deploy_dir = repo_root / "deploy"

        # 1. All deploy shell scripts, systemd units, and Nginx configs must use pure LF (no CRLF)
        for rel in (
            "setup-vps.sh",
            "redeploy.sh",
            "systemd/jimamet-backend.service",
            "systemd/jimamet-frontend.service",
            "systemd/jimamet-9router.service",
            "nginx/jimamet-domain.conf",
            "nginx/jimamet-ip.conf",
        ):
            raw_bytes = (deploy_dir / rel).read_bytes()
            self.assertNotIn(b"\r", raw_bytes, f"CRLF found in deploy/{rel}")

        setup_sh = (deploy_dir / "setup-vps.sh").read_text(encoding="utf-8")

        # 2. Systemd services use 3 isolated OS users, strict filesystem sandboxing, and FFmpeg/SQLite env hardening
        units = {
            "backend": ((deploy_dir / "systemd/jimamet-backend.service").read_text(encoding="utf-8"), "__BACKEND_USER__", "__BACKEND_GROUP__"),
            "frontend": ((deploy_dir / "systemd/jimamet-frontend.service").read_text(encoding="utf-8"), "__FRONTEND_USER__", "__FRONTEND_GROUP__"),
            "9router": ((deploy_dir / "systemd/jimamet-9router.service").read_text(encoding="utf-8"), "__NINEROUTER_USER__", "__NINEROUTER_GROUP__"),
        }
        for name, (text, user_ph, group_ph) in units.items():
            self.assertNotIn("__APP_USER__", text, f"{name} unit still shares __APP_USER__")
            self.assertIn(f"User={user_ph}", text)
            self.assertIn(f"Group={group_ph}", text)
            self.assertIn("ProtectSystem=strict", text)
            self.assertIn("ProtectHome=__PROTECT_HOME__", text)
            self.assertIn("PrivateTmp=true", text)
            self.assertIn("NoNewPrivileges=true", text)
            self.assertIn("StateDirectory=", text)
            for placeholder in set(re.findall(r"__[A-Z0-9_]+__", text)):
                self.assertIn(placeholder, setup_sh, f"Unreplaced placeholder {placeholder} in {name} unit")

        self.assertIn('OPENCV_FFMPEG_CAPTURE_OPTIONS=protocol_whitelist;file', units["backend"][0])
        self.assertIn("VALIDATED_FOODS_SQLITE_PATH=/var/lib/jimamet-backend/validated_foods.sqlite3", units["backend"][0])
        self.assertIn("Restart=always", units["9router"][0])

        # 3. Domain mode in setup-vps.sh excludes cleartext http:// origin and enforces SSL redirect, HSTS, Secure cookies, libgl1, and TOCTOU-free .env creation
        self.assertNotIn('http://${WEB_DOMAIN}', setup_sh)
        self.assertIn('DEFAULT_ORIGINS="https://${WEB_DOMAIN}"', setup_sh)
        self.assertIn('DEFAULT_SSL_REDIRECT="True"', setup_sh)
        self.assertIn('DEFAULT_HSTS_LINE="SECURE_HSTS_SECONDS=31536000"', setup_sh)
        self.assertIn('DEFAULT_COOKIE_LINE="COOKIE_SECURE=true"', setup_sh)
        self.assertIn('install -o root -g "${BACKEND_GROUP}" -m 640 /dev/null "${BACKEND_ENV}"', setup_sh)
        self.assertIn('chown "root:${BACKEND_GROUP}" "${BACKEND_ENV}"', setup_sh)
        self.assertIn('chmod 640 "${BACKEND_ENV}"', setup_sh)
        self.assertIn("libgl1", setup_sh)
        self.assertIn('APP_USER}" == "${BACKEND_USER}"', setup_sh)
        self.assertIn("certbot --nginx --redirect --hsts", setup_sh)

        # 4. ValidatedFoodModel._sqlite_path honors VALIDATED_FOODS_SQLITE_PATH for ProtectSystem=strict
        with patch.dict(os.environ, {"VALIDATED_FOODS_SQLITE_PATH": "/var/lib/jimamet-backend/validated_foods.sqlite3"}):
            self.assertEqual(ValidatedFoodModel._sqlite_path(), "/var/lib/jimamet-backend/validated_foods.sqlite3")

        # 5. Production settings decouple HSTS from SECURE_SSL_REDIRECT and strip localhost CSRF origins when DEBUG=False
        env_base = os.environ.copy()
        env_base.update(
            {
                "DEBUG": "False",
                "SECRET_KEY": "test-prod-secret-key-at-least-50-chars-long-0123456789",
                "ALLOWED_HOSTS": "jimamet.my.id,api.jimamet.my.id",
                "CORS_ALLOWED_ORIGINS": "https://jimamet.my.id",
                "CSRF_TRUSTED_ORIGINS": "https://jimamet.my.id",
                "SECURE_SSL_REDIRECT": "False",
                "SECURE_HSTS_SECONDS": "31536000",
                "PYTHONPATH": str(repo_root / "backend"),
            }
        )
        probe = (
            "import json, config.settings as s; "
            "print(json.dumps({"
            "'hsts': getattr(s, 'SECURE_HSTS_SECONDS', 0), "
            "'hsts_sub': getattr(s, 'SECURE_HSTS_INCLUDE_SUBDOMAINS', False), "
            "'ssl_redir': getattr(s, 'SECURE_SSL_REDIRECT', False), "
            "'csrf': s.CSRF_TRUSTED_ORIGINS"
            "}))"
        )
        out = subprocess.check_output([sys.executable, "-c", probe], env=env_base, text=True)
        parsed = __import__("json").loads(out.strip())
        self.assertEqual(parsed["hsts"], 31536000)
        self.assertIs(parsed["hsts_sub"], True)
        self.assertIs(parsed["ssl_redir"], False)
        self.assertEqual(parsed["csrf"], ["https://jimamet.my.id"])

        env_redir = dict(env_base, SECURE_SSL_REDIRECT="True")
        env_redir.pop("SECURE_HSTS_SECONDS", None)
        probe_redir = (
            "import json, config.settings as s; "
            "print(json.dumps({"
            "'hsts': getattr(s, 'SECURE_HSTS_SECONDS', 0), "
            "'ssl_redir': getattr(s, 'SECURE_SSL_REDIRECT', False), "
            "'exempt': getattr(s, 'SECURE_REDIRECT_EXEMPT', [])"
            "}))"
        )
        out_redir = subprocess.check_output([sys.executable, "-c", probe_redir], env=env_redir, text=True)
        parsed_redir = __import__("json").loads(out_redir.strip())
        self.assertEqual(parsed_redir["hsts"], 31536000)
        self.assertIs(parsed_redir["ssl_redir"], True)
        self.assertIn(r"^api/health/$", parsed_redir["exempt"])
        self.assertIn(r"^api/ready/$", parsed_redir["exempt"])

    def test_direct_pg_upsert_rpc_and_mark_chat_status_message_ids_validation(self):
        from psycopg import sql as pg_sql
        from api.supabase_client import _build_upsert_sql, _build_rpc_sql
        from api.controllers.coach_chat_controller import mark_chat_status

        q_upsert, v_upsert = _build_upsert_sql(
            pg_sql,
            "rag_documents",
            [
                {
                    "doc_key": "food:sate_ayam",
                    "doc_type": "food_nutrition",
                    "title": "Sate Ayam",
                    "content": "Energi 250 kkal",
                    "metadata": {"source": "TKPI"},
                    "embedding": [0.1, 0.2],
                }
            ],
            "doc_key",
        )
        sql_text = q_upsert.as_string()
        self.assertIn("ON CONFLICT", sql_text)
        self.assertIn("DO UPDATE SET", sql_text)
        self.assertIn("%s::vector", sql_text)
        self.assertEqual(v_upsert[-1], "[0.100000,0.200000]")

        q_rpc, v_rpc = _build_rpc_sql(
            pg_sql,
            "match_rag_documents",
            {"query_embedding": [0.5, 0.5], "match_threshold": 0.3, "match_count": 5},
        )
        rpc_text = q_rpc.as_string()
        self.assertIn("match_rag_documents", rpc_text)
        self.assertIn("%s::vector", rpc_text)
        self.assertEqual(v_rpc[0], "[0.500000,0.500000]")

        # Reject non-UUID or oversized message_ids at HTTP boundary
        from rest_framework.test import APIRequestFactory, force_authenticate

        factory = APIRequestFactory()
        bad_req = factory.post(
            "/api/consultations/00000000-0000-0000-0000-000000000002/chat/status/",
            {"status": "read", "message_ids": ["not-a-uuid,id.eq.1"]},
            format="json",
        )
        force_authenticate(bad_req, user=self.patient_a)
        self.assertEqual(
            mark_chat_status(bad_req, "00000000-0000-0000-0000-000000000002").status_code,
            400,
        )


if __name__ == "__main__":
    unittest.main()

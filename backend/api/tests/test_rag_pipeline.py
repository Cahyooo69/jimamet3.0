"""
TDD Test Suite for End-to-End Hybrid RAG Pipeline:
- EmbeddingService (optional lazy Gemini 768-dim embeddings, L2 normalization, caching, fallback)
- RAGService (pure-Python TF-IDF corpus indexing, local dense search, pgvector RPC, RRF fusion)
- NutriCoach AI RAG grounding & citation metadata (PredictionService.chat via 9Router)
- Food Detection RAG grounding for fallback macro estimation (detection_nutrition)
- RAG API Controller endpoints (/api/rag/status/, /api/rag/search/, /api/rag/sync/)
"""

import os
import unittest
from unittest.mock import patch, MagicMock
import numpy as np
from django.test import override_settings
from rest_framework.test import APIRequestFactory, force_authenticate

from api.services.embedding_service import EmbeddingService
from api.services.rag_service import RAGService
from api.services.prediction_service import PredictionService
from api.services import detection_nutrition
from api.controllers.rag_controller import rag_status_api, rag_search_api, rag_sync_api


class DummyAuthUser:
    is_authenticated = True

    def __init__(self, user_id="u-rag-1", username="raguser", role="user"):
        self.id = user_id
        self.pk = user_id
        self.username = username
        self.role = role


def _fake_unit_vec(dim: int = 768, hot_index: int = 0) -> list[float]:
    vec = np.zeros(dim, dtype=np.float32)
    vec[hot_index % dim] = 0.9
    vec[(hot_index + 1) % dim] = 0.43589
    norm = np.linalg.norm(vec)
    return (vec / norm).tolist()


class TestEmbeddingService(unittest.TestCase):
    """Unit tests for optional lazy Gemini EmbeddingService."""

    def test_embed_query_returns_none_when_no_api_key(self):
        with patch.dict(os.environ, {}, clear=True):
            vec = EmbeddingService.embed_query("kalori sate ayam", use_cache=False)
            self.assertIsNone(vec)

    def test_embed_query_returns_none_when_sdk_unavailable(self):
        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}):
            with patch("api.services.embedding_service._load_genai", return_value=(None, None)):
                self.assertIsNone(EmbeddingService.embed_query("kalori sate ayam", use_cache=False))
                self.assertIsNone(EmbeddingService.embed_documents(["doc 1"]))

    def test_embed_query_normalizes_and_caches_vector(self):
        fake_emb_obj = MagicMock()
        fake_emb_obj.values = [3.0, 4.0] + [0.0] * 766
        fake_resp = MagicMock()
        fake_resp.embeddings = [fake_emb_obj]

        mock_client = MagicMock()
        mock_client.models.embed_content.return_value = fake_resp
        mock_genai = MagicMock()
        mock_genai.Client.return_value = mock_client
        mock_types = MagicMock()

        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}):
            with patch("api.services.embedding_service._load_genai", return_value=(mock_genai, mock_types)):
                vec1 = EmbeddingService.embed_query("nutrisi tempe mendoan unik 123", use_cache=True)
                vec2 = EmbeddingService.embed_query("nutrisi tempe mendoan unik 123", use_cache=True)

        self.assertIsNotNone(vec1)
        self.assertEqual(len(vec1), 768)
        self.assertAlmostEqual(float(np.linalg.norm(vec1)), 1.0, places=5)
        self.assertAlmostEqual(vec1[0], 0.6, places=4)
        self.assertAlmostEqual(vec1[1], 0.8, places=4)
        self.assertEqual(vec1, vec2)
        self.assertEqual(mock_client.models.embed_content.call_count, 1)

    def test_embed_documents_batches_and_normalizes(self):
        def _fake_embed_content(*, model, contents, config=None):
            resp = MagicMock()
            embs = []
            for idx, _ in enumerate(contents):
                e = MagicMock()
                e.values = _fake_unit_vec(768, idx)
                embs.append(e)
            resp.embeddings = embs
            return resp

        mock_client = MagicMock()
        mock_client.models.embed_content.side_effect = _fake_embed_content
        mock_genai = MagicMock()
        mock_genai.Client.return_value = mock_client
        mock_types = MagicMock()

        texts = [f"Dokumen nutrisi ke-{i}" for i in range(5)]
        with patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}):
            with patch("api.services.embedding_service._load_genai", return_value=(mock_genai, mock_types)):
                vectors = EmbeddingService.embed_documents(texts, batch_size=2)

        self.assertIsNotNone(vectors)
        self.assertEqual(len(vectors), 5)
        self.assertEqual(mock_client.models.embed_content.call_count, 3)  # ceil(5/2) = 3


class TestRAGServiceHybridRetrieval(unittest.TestCase):
    """Unit & integration tests for RAGService corpus loading and hybrid retrieval."""

    @classmethod
    def setUpClass(cls):
        RAGService.initialize(force_reload=True)

    def test_corpus_loads_foods_and_clinical_guidelines(self):
        status_info = RAGService.get_status()
        self.assertTrue(status_info["initialized"])
        self.assertGreater(status_info["food_documents"], 400)
        self.assertGreaterEqual(status_info["guideline_documents"], 12)
        self.assertEqual(
            status_info["total_documents"],
            status_info["food_documents"] + status_info["guideline_documents"],
        )

    def test_lexical_search_food_nutrition(self):
        results = RAGService.search(
            "Berapa kalori dan protein Sate Ayam?",
            top_k=5,
            doc_type="food_nutrition",
            use_dense=False,
        )
        self.assertGreater(len(results), 0)
        top_titles = " ".join(r["title"].lower() for r in results)
        self.assertIn("sate ayam", top_titles)
        self.assertEqual(results[0]["doc_type"], "food_nutrition")

    def test_lexical_search_clinical_guidelines(self):
        results = RAGService.search(
            "Batas aman konsumsi gula garam lemak harian Kemenkes G4 G1 L5",
            top_k=3,
            doc_type="clinical_guideline",
            use_dense=False,
        )
        self.assertGreater(len(results), 0)
        self.assertEqual(results[0]["doc_type"], "clinical_guideline")
        self.assertIn("gula", results[0]["content"].lower())

    def test_hybrid_rrf_combines_pgvector_and_lexical(self):
        fake_q_vec = _fake_unit_vec(768, 7)
        pgvector_rows = [
            {
                "id": "uuid-1",
                "doc_key": "guideline:rekomendasi_makan_malam_sehat",
                "doc_type": "clinical_guideline",
                "title": "Rekomendasi Menu Makan Malam Sehat, Tinggi Protein, & Rendah Kalori",
                "content": "Makan malam ideal mengutamakan protein berkualitas 25-35g dan sayuran.",
                "metadata": {"source": "Panduan Praktis Dietetik Harian"},
                "similarity": 0.89,
            }
        ]

        with patch.object(EmbeddingService, "embed_query", return_value=fake_q_vec):
            with patch.object(RAGService, "_query_pgvector", return_value=pgvector_rows):
                results = RAGService.search(
                    "menu makan malam tinggi protein",
                    top_k=4,
                    use_dense=True,
                )

        self.assertGreater(len(results), 0)
        modes = {r["retrieval_mode"] for r in results}
        self.assertIn("hybrid_pgvector", modes)
        doc_keys = [r["doc_key"] for r in results]
        self.assertIn("guideline:rekomendasi_makan_malam_sehat", doc_keys)

    def test_retrieve_coach_context_builds_prompt_block_and_sources(self):
        ctx = RAGService.retrieve_coach_context(
            message="Apakah Indomie goreng sehat dan bagaimana cara membuatnya lebih bergizi?",
            history=[{"sender": "user", "message": "Saya sedang defisit kalori"}],
            user_goal="lose",
            top_k_foods=3,
            top_k_guidelines=2,
            use_dense=False,
        )
        self.assertIn("context_text", ctx)
        self.assertIn("sources", ctx)
        self.assertGreater(len(ctx["sources"]), 0)
        self.assertIn("Indomie", ctx["context_text"])
        for src in ctx["sources"]:
            self.assertIn("title", src)
            self.assertIn("doc_type", src)
            self.assertIn("score", src)

    def test_retrieve_food_rag_context_for_detection(self):
        food_rag = RAGService.retrieve_food_rag_context("Nasi Goreng Kampung", top_k=4, use_dense=False)
        self.assertIn("candidates", food_rag)
        self.assertIn("context_text", food_rag)
        self.assertGreater(len(food_rag["candidates"]), 0)

    def test_sync_to_pgvector_embeds_and_upserts(self):
        with patch.object(
            EmbeddingService,
            "embed_documents",
            side_effect=lambda texts, **kw: [_fake_unit_vec(768, i) for i in range(len(texts))],
        ):
            with patch("api.services.rag_service.supabase.upsert") as mock_upsert:
                mock_upsert.return_value = []
                summary = RAGService.sync_to_pgvector(batch_size=200, save_local=False)

        self.assertTrue(summary["success"])
        self.assertGreater(summary["embedded_count"], 400)
        self.assertGreaterEqual(mock_upsert.call_count, 2)

        # Also test hybrid_local_dense search once _dense_matrix is populated in memory
        fake_q = _fake_unit_vec(768, 0)
        with patch.object(EmbeddingService, "embed_query", return_value=fake_q):
            with patch.object(RAGService, "_query_pgvector", return_value=None):
                dense_hits = RAGService.search("gizi seimbang isi piringku", top_k=3, use_dense=True)
        self.assertGreater(len(dense_hits), 0)
        self.assertEqual(dense_hits[0]["retrieval_mode"], "hybrid_local_dense")


class TestRAGServiceIntegrations(unittest.TestCase):
    """Integration tests verifying PredictionService & detection_nutrition use RAG context."""

    @override_settings(DATABASE_URL="")
    @patch("api.cache.delete")
    @patch("api.models.CoachSessionModel.update")
    @patch("api.models.CoachMessageModel.create_many")
    @patch("api.services.prediction_service.call_ninerouter")
    @patch("api.services.prediction_service.is_ninerouter_configured", return_value=True)
    @patch("api.services.prediction_service.PredictionService._build_nutrition_context")
    @patch("api.models.CoachMessageModel.find_by_session")
    @patch("api.models.CoachSessionModel.find_by_id_and_user")
    def test_prediction_service_chat_injects_rag_and_returns_sources(
        self,
        mock_find_sess,
        mock_find_msg,
        mock_nutrition,
        _mock_nr_cfg,
        mock_ninerouter,
        _mock_create_many,
        mock_update_sess,
        _mock_cache_del,
    ):
        mock_find_sess.return_value = {"id": "sess-1", "title": "Sesi RAG", "user_id": "u-1"}
        mock_find_msg.return_value = []
        mock_nutrition.return_value = {
            "target_calories": 1800,
            "total_cal": 450,
            "total_protein": 25,
            "total_carbs": 50,
            "total_fat": 15,
            "total_fiber": 6,
            "goal": "lose",
            "meals_today": ["Sate Ayam"],
        }
        mock_ninerouter.return_value = "Berdasarkan data gizi, Tempe mendoan mengandung sekitar 200 kkal per 100g."
        mock_update_sess.return_value = {"id": "sess-1", "title": "Kalori tempe mendoan"}

        with patch.object(EmbeddingService, "embed_query", return_value=None):
            result = PredictionService.chat(
                "u-1",
                "sess-1",
                "Berapa kalori tempe mendoan dan batas minyak harian?",
            )

        self.assertIn("rag_sources", result)
        self.assertIsInstance(result["rag_sources"], list)
        self.assertGreater(len(result["rag_sources"]), 0)

        # Verify system prompt sent to 9Router actually contains retrieved RAG context
        sent_messages = mock_ninerouter.call_args[0][0]
        system_prompt = sent_messages[0]["content"]
        self.assertIn("REFERENSI BASIS PENGETAHUAN", system_prompt)
        self.assertIn("Tempe mendoan", system_prompt)

    def test_detection_nutrition_unmatched_food_uses_rag_grounded_ai_fallback(self):
        captured_prompts = []

        def _fake_ninerouter(messages, **_kwargs):
            captured_prompts.append(messages[0]["content"])
            return (
                '{"food_name":"Nasi Campur Bali Spesial",'
                '"food_portion":{"serving_size":200,"serving_unit":"g"},'
                '"food_nutrition":{"calories":310,"protein":18,"carbs":32,"fat":12,"fiber":2.5,"sugar":3}}'
            )

        with (
            patch("api.services.food_catalog_service.FoodCatalogService.find_approved_match", return_value=None),
            patch.object(EmbeddingService, "embed_query", return_value=None),
            patch("api.services.detection_nutrition.is_ninerouter_configured", return_value=True),
            patch("api.services.detection_nutrition.call_ninerouter", side_effect=_fake_ninerouter),
        ):
            res = detection_nutrition.get_nutrition_data("Hidangan_Nusantara_Spesial_Ayam_Nasi_99")

        self.assertEqual(res["calories"], 310.0)
        self.assertEqual(res["source"], "rag_ai_9router")
        self.assertIn("rag_references", res)
        self.assertEqual(len(captured_prompts), 1)
        self.assertIn("REFERENSI PANGAN TERDEKAT", captured_prompts[0])


class TestRAGControllerEndpoints(unittest.TestCase):
    """API endpoint tests for /api/rag/status/, /api/rag/search/, and /api/rag/sync/."""

    def setUp(self):
        self.factory = APIRequestFactory()

    def test_rag_status_endpoint(self):
        req_unauth = self.factory.get("/api/rag/status/")
        self.assertIn(rag_status_api(req_unauth).status_code, (401, 403))

        req = self.factory.get("/api/rag/status/")
        force_authenticate(req, user=DummyAuthUser(role="user"))
        resp = rag_status_api(req)
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.data["initialized"])
        self.assertIn("total_documents", resp.data)

    def test_rag_search_endpoint_validation_and_results(self):
        req_unauth = self.factory.get("/api/rag/search/?q=ayam")
        self.assertIn(rag_search_api(req_unauth).status_code, (401, 403))

        user = DummyAuthUser(role="user")
        req_bad = self.factory.get("/api/rag/search/?q=")
        force_authenticate(req_bad, user=user)
        self.assertEqual(rag_search_api(req_bad).status_code, 400)

        req_long = self.factory.get("/api/rag/search/?q=" + ("a" * 305))
        force_authenticate(req_long, user=user)
        self.assertEqual(rag_search_api(req_long).status_code, 400)

        req_type = self.factory.get("/api/rag/search/?q=ayam&type=invalid_type")
        force_authenticate(req_type, user=user)
        self.assertEqual(rag_search_api(req_type).status_code, 400)

        req_k = self.factory.get("/api/rag/search/?q=ayam&k=abc")
        force_authenticate(req_k, user=user)
        self.assertEqual(rag_search_api(req_k).status_code, 400)

        with patch.object(EmbeddingService, "embed_query", return_value=None):
            req_ok = self.factory.get("/api/rag/search/?q=sate+ayam+tinggi+protein&k=4")
            force_authenticate(req_ok, user=user)
            resp_ok = rag_search_api(req_ok)
        self.assertEqual(resp_ok.status_code, 200)
        self.assertGreater(len(resp_ok.data["results"]), 0)

    def test_rag_embeddings_path_honors_env_override_for_readonly_vps(self):
        with patch.dict(os.environ, {"RAG_EMBEDDINGS_PATH": "/var/lib/jimamet-backend/rag_embeddings_768.npz"}):
            self.assertEqual(RAGService._embeddings_path(), "/var/lib/jimamet-backend/rag_embeddings_768.npz")

    def test_rag_sync_requires_nutritionist_auth_and_triggers_sync(self):
        req_unauth = self.factory.post("/api/rag/sync/")
        self.assertIn(rag_sync_api(req_unauth).status_code, (401, 403))

        # Regular patient user must be rejected with 403
        req_patient = self.factory.post("/api/rag/sync/")
        force_authenticate(req_patient, user=DummyAuthUser(role="user"))
        self.assertEqual(rag_sync_api(req_patient).status_code, 403)

        # Authenticated nutritionist succeeds
        req_auth = self.factory.post("/api/rag/sync/")
        force_authenticate(req_auth, user=DummyAuthUser(role="nutritionist"))
        with patch.object(
            RAGService,
            "sync_to_pgvector",
            return_value={"success": True, "embedded_count": 555, "upserted_count": 555},
        ):
            resp_auth = rag_sync_api(req_auth)
        self.assertEqual(resp_auth.status_code, 200)
        self.assertTrue(resp_auth.data["success"])

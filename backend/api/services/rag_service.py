"""
Unified Hybrid RAG (Retrieval-Augmented Generation) Service for Jimamet.

Combines:
1. Dense Semantic Vector Search via Supabase `pgvector` (`match_rag_documents` RPC)
   with automatic sub-millisecond fallback to local cached 768-dim embeddings (`.npz`)
2. Sparse Lexical Search via dual-channel Word (1,2) + Char (3,5) TF-IDF
3. Reciprocal Rank Fusion (RRF) + weighted similarity blending across:
   - Indonesian Food Nutrition Database (`indonesian_foods_nutrition.csv`)
   - Clinical & Kemenkes RI Dietary Guidelines (`clinical_nutrition_guidelines.json`)
"""

import os
import re
import csv
import json
import time
import hashlib
import logging
import threading
from typing import Any, Dict, List, Optional

import numpy as np
from django.conf import settings

from api.supabase_client import supabase
from api.services.embedding_service import EmbeddingService
from api.services.nutrition_retrieval_service import (
    NutritionRetrievalService,
    _SparseTfidfIndex,
)

logger = logging.getLogger(__name__)


class RAGService:
    """Hybrid dense (`pgvector` / local NumPy) + sparse (TF-IDF) RAG engine."""

    BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    GUIDELINES_PATH = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "knowledge_base",
        "clinical_nutrition_guidelines.json",
    )
    LOCAL_EMBEDDINGS_PATH = os.path.join(BASE_DIR, "ml_models", "rag_embeddings_768.npz")

    _CSV_CANDIDATE_PATHS = [
        os.path.join(BASE_DIR, "indonesian_foods_nutrition.csv"),
        os.path.join(os.path.dirname(BASE_DIR), "indonesian_foods_nutrition.csv"),
    ]

    _STOPWORDS_ID = {
        "yang", "dan", "di", "ke", "dari", "untuk", "pada", "adalah", "ini", "itu",
        "dengan", "atau", "apakah", "berapa", "bagaimana", "apa", "saja", "saya",
        "aku", "kamu", "anda", "hari", "dalam", "jika", "bisa", "agar", "supaya",
        "seperti", "lebih", "paling", "sekitar", "per", "oleh", "tentang", "cara",
    }

    _lock = threading.Lock()
    _is_initialized: bool = False
    _documents: List[Dict[str, Any]] = []
    _doc_by_key: Dict[str, Dict[str, Any]] = {}
    _doc_index_by_key: Dict[str, int] = {}
    _food_count: int = 0
    _guideline_count: int = 0

    # Lexical pure-Python TF-IDF indexes
    _word_index: Optional[_SparseTfidfIndex] = None
    _char_index: Optional[_SparseTfidfIndex] = None
    _cleaned_titles: List[str] = []

    # Optional local dense embedding matrix (N x 768, float32 L2-normalized)
    _dense_matrix: Optional[np.ndarray] = None
    _dense_cache_map: Dict[str, tuple[str, np.ndarray]] = {}
    _embedded_doc_count: int = 0

    # Supabase pgvector circuit breaker state
    _pgvector_available: Optional[bool] = None
    _pgvector_checked_at: float = 0.0
    _PGVECTOR_RETRY_COOLDOWN_SEC: float = 60.0

    @classmethod
    def _slugify(cls, text: str) -> str:
        slug = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")
        return slug[:80] or "item"

    @classmethod
    def _clean_search_text(cls, text: str, drop_stopwords: bool = True) -> str:
        if not text:
            return ""
        cleaned = text.lower().replace("_", " ").replace("-", " ")
        cleaned = re.sub(r"[^\w\s]", " ", cleaned)
        tokens = cleaned.split()
        if drop_stopwords:
            filtered = [t for t in tokens if t not in cls._STOPWORDS_ID]
            if filtered:
                tokens = filtered
        return " ".join(tokens).strip()

    @staticmethod
    def _parse_float(val: Any) -> float:
        if val is None:
            return 0.0
        m = re.search(r"[\d\.]+", str(val))
        return float(m.group()) if m else 0.0

    @staticmethod
    def _content_hash(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]

    @classmethod
    def _classify_food_tags(cls, energy: float, protein: float, carbs: float, fat: float) -> List[str]:
        tags = []
        if protein >= 18.0:
            tags.append("tinggi protein")
        elif protein >= 10.0:
            tags.append("sumber protein")
        if energy <= 120.0:
            tags.append("rendah kalori")
        elif energy >= 350.0:
            tags.append("padat kalori")
        if fat <= 3.5:
            tags.append("rendah lemak")
        elif fat >= 18.0:
            tags.append("tinggi lemak")
        if carbs >= 40.0:
            tags.append("sumber karbohidrat")
        elif carbs <= 5.0:
            tags.append("rendah karbohidrat")
        return tags or ["pangan indonesia"]

    @classmethod
    def _find_csv_path(cls) -> Optional[str]:
        for path in cls._CSV_CANDIDATE_PATHS:
            if os.path.exists(path):
                return path
        return None

    @classmethod
    def _load_food_documents(cls) -> List[Dict[str, Any]]:
        csv_path = cls._find_csv_path()
        if not csv_path:
            logger.warning("[RAGService] Food CSV not found at %s", cls._CSV_CANDIDATE_PATHS)
            return []

        docs: List[Dict[str, Any]] = []
        seen_keys: Dict[str, int] = {}

        with open(csv_path, newline="", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                food_name = (row.get("food_name") or "").strip()
                if not food_name or food_name.lower() == "unknown":
                    continue

                energy = cls._parse_float(row.get("energy"))
                fat = cls._parse_float(row.get("total_fat"))
                carbs = cls._parse_float(row.get("total_carbohydrates"))
                protein = cls._parse_float(row.get("protein"))
                tags = cls._classify_food_tags(energy, protein, carbs, fat)

                base_key = f"food:{cls._slugify(food_name)}"
                if base_key in seen_keys:
                    seen_keys[base_key] += 1
                    doc_key = f"{base_key}_{seen_keys[base_key]}"
                else:
                    seen_keys[base_key] = 1
                    doc_key = base_key

                content = (
                    f"Data Komposisi Gizi {food_name} (per 100 gram porsi dapat dimakan): "
                    f"Energi {energy:.1f} kkal, Protein {protein:.1f} g, "
                    f"Karbohidrat {carbs:.1f} g, Lemak total {fat:.1f} g. "
                    f"Karakteristik nutrisi: {', '.join(tags)}."
                )

                docs.append(
                    {
                        "doc_key": doc_key,
                        "doc_type": "food_nutrition",
                        "title": food_name,
                        "content": content,
                        "metadata": {
                            "food_name": food_name,
                            "energy_100g": energy,
                            "protein_100g": protein,
                            "carbs_100g": carbs,
                            "fat_100g": fat,
                            "tags": tags,
                            "source": "Basis Data Gizi Makanan Indonesia (TKPI/Dataset Jimamet)",
                        },
                    }
                )
        return docs

    @classmethod
    def _load_guideline_documents(cls) -> List[Dict[str, Any]]:
        if not os.path.exists(cls.GUIDELINES_PATH):
            logger.warning("[RAGService] Clinical guidelines JSON not found at %s", cls.GUIDELINES_PATH)
            return []

        with open(cls.GUIDELINES_PATH, "r", encoding="utf-8") as f:
            items = json.load(f)

        docs: List[Dict[str, Any]] = []
        for item in items:
            doc_key = item.get("doc_key") or f"guideline:{cls._slugify(item.get('title', 'pedoman'))}"
            docs.append(
                {
                    "doc_key": doc_key,
                    "doc_type": "clinical_guideline",
                    "title": item["title"],
                    "content": item["content"],
                    "metadata": {
                        "category": item.get("category", "umum"),
                        "source": item.get("source", "Pedoman Gizi Kemenkes RI"),
                        "keywords": item.get("keywords", []),
                    },
                }
            )
        return docs

    @classmethod
    def _embeddings_path(cls) -> str:
        override = os.getenv("RAG_EMBEDDINGS_PATH", "").strip()
        return override if override else cls.LOCAL_EMBEDDINGS_PATH

    @classmethod
    def _load_local_embeddings_cache(cls, documents: List[Dict[str, Any]]) -> Optional[np.ndarray]:
        """Load precomputed 768-dim embeddings from local `.npz` if available."""
        emb_path = cls._embeddings_path()
        if not os.path.exists(emb_path):
            return None

        try:
            data = np.load(emb_path, allow_pickle=False)
            keys = data["doc_keys"].tolist()
            hashes = data["content_hashes"].tolist()
            vectors = data["embeddings"].astype(np.float32)

            cache_map: Dict[str, tuple[str, np.ndarray]] = {}
            for k, h, v in zip(keys, hashes, vectors):
                cache_map[str(k)] = (str(h), v)
            cls._dense_cache_map = cache_map

            # Build aligned matrix if all documents have matching vectors
            aligned = np.zeros((len(documents), EmbeddingService.EMBEDDING_DIM), dtype=np.float32)
            matched = 0
            for idx, doc in enumerate(documents):
                entry = cache_map.get(doc["doc_key"])
                if entry is not None:
                    aligned[idx] = entry[1]
                    matched += 1

            cls._embedded_doc_count = matched
            if matched > 0:
                logger.info(
                    "[RAGService] Loaded %d/%d cached dense embeddings from %s",
                    matched,
                    len(documents),
                    emb_path,
                )
                return aligned
        except Exception as exc:
            logger.warning("[RAGService] Could not load local embeddings cache: %s", exc)
        return None

    @classmethod
    def initialize(cls, force_reload: bool = False) -> bool:
        """Load corpus documents and build dual TF-IDF + local dense indexes."""
        with cls._lock:
            if cls._is_initialized and not force_reload:
                return True

            food_docs = cls._load_food_documents()
            guideline_docs = cls._load_guideline_documents()
            documents = guideline_docs + food_docs
            if not documents:
                logger.error("[RAGService] No RAG documents could be loaded.")
                return False

            lexical_corpus: List[str] = []
            cleaned_titles: List[str] = []
            for doc in documents:
                kw = " ".join(doc["metadata"].get("keywords", []))
                tags = " ".join(doc["metadata"].get("tags", []))
                combined = f"{doc['title']} {doc['title']} {kw} {tags} {doc['content']}"
                lexical_corpus.append(cls._clean_search_text(combined, drop_stopwords=True))
                cleaned_titles.append(cls._clean_search_text(doc["title"], drop_stopwords=False))

            word_index = _SparseTfidfIndex("word", (1, 2))
            word_index.fit(lexical_corpus)
            char_index = _SparseTfidfIndex("char_wb", (3, 5))
            char_index.fit(lexical_corpus)

            cls._word_index = word_index
            cls._char_index = char_index

            cls._documents = documents
            cls._doc_by_key = {d["doc_key"]: d for d in documents}
            cls._doc_index_by_key = {d["doc_key"]: i for i, d in enumerate(documents)}
            cls._cleaned_titles = cleaned_titles
            cls._food_count = len(food_docs)
            cls._guideline_count = len(guideline_docs)
            cls._dense_matrix = cls._load_local_embeddings_cache(documents)
            cls._is_initialized = True

            logger.info(
                "[RAGService] Initialized %d RAG documents (%d foods, %d clinical guidelines).",
                len(documents),
                cls._food_count,
                cls._guideline_count,
            )
            return True

    @classmethod
    def get_status(cls) -> Dict[str, Any]:
        if not cls._is_initialized:
            cls.initialize()
        return {
            "initialized": cls._is_initialized,
            "total_documents": len(cls._documents),
            "food_documents": cls._food_count,
            "guideline_documents": cls._guideline_count,
            "embedded_documents": cls._embedded_doc_count,
            "local_dense_ready": cls._dense_matrix is not None,
            "pgvector_available": cls._pgvector_available,
            "embedding_model": EmbeddingService.MODEL_NAME,
            "embedding_dim": EmbeddingService.EMBEDDING_DIM,
        }

    @classmethod
    def _lexical_rank(
        cls,
        query: str,
        top_k: int = 15,
        doc_type: Optional[str] = None,
    ) -> List[tuple[int, float]]:
        clean_q = cls._clean_search_text(query, drop_stopwords=True)
        raw_q = cls._clean_search_text(query, drop_stopwords=False)
        if not clean_q:
            clean_q = raw_q
        if not clean_q:
            return []

        if cls._word_index is None or cls._char_index is None:
            return []

        sim_word = cls._word_index.cosine_scores(clean_q)
        sim_char = cls._char_index.cosine_scores(clean_q)
        scores = [(0.62 * sw) + (0.38 * sc) for sw, sc in zip(sim_word, sim_char)]

        q_tokens = set(clean_q.split())
        ranked: List[tuple[int, float]] = []
        for idx, doc in enumerate(cls._documents):
            if doc_type and doc["doc_type"] != doc_type:
                continue
            score = scores[idx]
            title_clean = cls._cleaned_titles[idx]
            if title_clean and title_clean in raw_q:
                score += 0.25
            elif q_tokens:
                title_tokens = set(title_clean.split())
                overlap = len(q_tokens & title_tokens)
                if overlap > 0:
                    score += min(0.18, 0.07 * overlap)
            if score > 0.0:
                ranked.append((idx, float(score)))

        ranked.sort(key=lambda item: item[1], reverse=True)
        return ranked[:top_k]

    @classmethod
    def _query_pgvector(
        cls,
        query_embedding: List[float],
        top_k: int = 10,
        doc_type: Optional[str] = None,
        threshold: float = 0.25,
    ) -> Optional[List[Dict[str, Any]]]:
        """Query Supabase `match_rag_documents` RPC with automatic cooldown on error."""
        if not supabase.uses_postgres and (
            not getattr(settings, "SUPABASE_REST_URL", "") or not getattr(settings, "SUPABASE_KEY", "")
        ):
            return None

        now = time.monotonic()
        if cls._pgvector_available is False and (now - cls._pgvector_checked_at) < cls._PGVECTOR_RETRY_COOLDOWN_SEC:
            return None

        try:
            payload = {
                "query_embedding": query_embedding,
                "match_threshold": float(threshold),
                "match_count": int(top_k),
                "filter_doc_type": doc_type,
            }
            rows = supabase.rpc("match_rag_documents", payload)
            cls._pgvector_available = True
            cls._pgvector_checked_at = now
            return rows if isinstance(rows, list) else []
        except Exception as exc:
            cls._pgvector_available = False
            cls._pgvector_checked_at = now
            logger.debug("[RAGService] pgvector RPC unavailable, falling back to local index: %s", exc)
            return None

    @classmethod
    def _query_local_dense(
        cls,
        query_embedding: List[float],
        top_k: int = 10,
        doc_type: Optional[str] = None,
        threshold: float = 0.25,
    ) -> List[tuple[int, float]]:
        if cls._dense_matrix is None:
            return []

        q_arr = np.asarray(query_embedding, dtype=np.float32)
        sims = cls._dense_matrix @ q_arr
        if doc_type:
            for idx, doc in enumerate(cls._documents):
                if doc["doc_type"] != doc_type:
                    sims[idx] = -1.0

        top_indices = np.argsort(sims)[::-1][:top_k]
        return [(int(i), float(sims[i])) for i in top_indices if sims[i] >= threshold]

    @classmethod
    def search(
        cls,
        query: str,
        top_k: int = 6,
        doc_type: Optional[str] = None,
        threshold: float = 0.14,
        use_dense: bool = True,
    ) -> List[Dict[str, Any]]:
        """
        Execute Hybrid RAG Search combining dense vector similarity (`pgvector` or local `.npz`)
        and sparse dual-channel TF-IDF via Reciprocal Rank Fusion (RRF).
        """
        if not cls._is_initialized and not cls.initialize():
            return []

        if not query or not query.strip():
            return []

        candidate_pool = max(top_k * 3, 12)
        lexical_hits = cls._lexical_rank(query, top_k=candidate_pool, doc_type=doc_type)

        dense_by_key: Dict[str, tuple[int, float, Dict[str, Any]]] = {}
        retrieval_mode = "lexical_tfidf"

        if use_dense:
            pg_in_cooldown = (
                cls._pgvector_available is False
                and (time.monotonic() - cls._pgvector_checked_at) < cls._PGVECTOR_RETRY_COOLDOWN_SEC
                and getattr(cls._query_pgvector, "__name__", "") == "_query_pgvector"
            )
            can_use_dense = (cls._dense_matrix is not None) or (not pg_in_cooldown)
            q_vec = EmbeddingService.embed_query(query) if can_use_dense else None
            if q_vec is not None:
                pg_rows = cls._query_pgvector(
                    q_vec,
                    top_k=candidate_pool,
                    doc_type=doc_type,
                    threshold=max(0.20, threshold),
                )
                if pg_rows:
                    retrieval_mode = "hybrid_pgvector"
                    for rank_idx, row in enumerate(pg_rows):
                        d_key = row.get("doc_key")
                        if not d_key:
                            continue
                        doc_obj = cls._doc_by_key.get(d_key) or {
                            "doc_key": d_key,
                            "doc_type": row.get("doc_type", doc_type or "food_nutrition"),
                            "title": row.get("title", ""),
                            "content": row.get("content", ""),
                            "metadata": row.get("metadata") or {},
                        }
                        dense_by_key[d_key] = (rank_idx, float(row.get("similarity", 0.0)), doc_obj)
                elif cls._dense_matrix is not None:
                    local_hits = cls._query_local_dense(
                        q_vec,
                        top_k=candidate_pool,
                        doc_type=doc_type,
                        threshold=max(0.20, threshold),
                    )
                    if local_hits:
                        retrieval_mode = "hybrid_local_dense"
                        for rank_idx, (doc_idx, sim_val) in enumerate(local_hits):
                            doc_obj = cls._documents[doc_idx]
                            dense_by_key[doc_obj["doc_key"]] = (rank_idx, sim_val, doc_obj)

        lexical_by_key: Dict[str, tuple[int, float, Dict[str, Any]]] = {}
        for rank_idx, (doc_idx, lex_score) in enumerate(lexical_hits):
            doc_obj = cls._documents[doc_idx]
            lexical_by_key[doc_obj["doc_key"]] = (rank_idx, lex_score, doc_obj)

        all_keys = set(dense_by_key.keys()) | set(lexical_by_key.keys())
        if not all_keys:
            return []

        rrf_k = 60.0
        fused_results: List[Dict[str, Any]] = []
        has_dense = bool(dense_by_key)

        for d_key in all_keys:
            dense_entry = dense_by_key.get(d_key)
            lex_entry = lexical_by_key.get(d_key)

            doc_obj = (dense_entry or lex_entry)[2]
            if doc_type and doc_obj.get("doc_type") != doc_type:
                continue

            dense_sim = dense_entry[1] if dense_entry else 0.0
            lex_sim = min(1.0, lex_entry[1]) if lex_entry else 0.0

            rrf_score = 0.0
            if dense_entry is not None:
                rrf_score += 0.60 / (rrf_k + dense_entry[0] + 1)
            if lex_entry is not None:
                rrf_score += 0.40 / (rrf_k + lex_entry[0] + 1)

            # Normalized RRF bonus (~0..0.20) + weighted similarity
            norm_rrf = rrf_score * (rrf_k + 1) * 0.20
            if has_dense:
                combined_score = (0.52 * dense_sim) + (0.38 * lex_sim) + norm_rrf
            else:
                combined_score = (0.85 * lex_sim) + norm_rrf

            if combined_score < threshold:
                continue

            fused_results.append(
                {
                    "doc_key": doc_obj["doc_key"],
                    "doc_type": doc_obj["doc_type"],
                    "title": doc_obj["title"],
                    "content": doc_obj["content"],
                    "metadata": doc_obj.get("metadata", {}),
                    "score": round(float(combined_score), 4),
                    "dense_score": round(float(dense_sim), 4),
                    "lexical_score": round(float(lex_sim), 4),
                    "retrieval_mode": retrieval_mode,
                }
            )

        fused_results.sort(key=lambda x: x["score"], reverse=True)
        return fused_results[:top_k]

    @classmethod
    def retrieve_coach_context(
        cls,
        message: str,
        history: Optional[List[Dict[str, Any]]] = None,
        user_goal: Optional[str] = None,
        top_k_foods: int = 5,
        top_k_guidelines: int = 3,
        use_dense: bool = True,
    ) -> Dict[str, Any]:
        """
        Retrieve relevant clinical nutrition guidelines + Indonesian food composition records
        for NutriCoach AI conversational RAG grounding.
        """
        expanded_query = (message or "").strip()
        # Expand short follow-up questions with the previous user message
        if history and len(expanded_query.split()) <= 5:
            prev_user_msgs = [m.get("message", "") for m in history if m.get("sender") == "user" and m.get("message")]
            if prev_user_msgs:
                expanded_query = f"{prev_user_msgs[-1]} {expanded_query}"

        goal_map = {
            "lose": "defisit kalori penurunan berat badan",
            "gain": "surplus kalori pembentukan otot",
            "maintain": "gizi seimbang pemeliharaan berat badan",
        }
        guideline_query = expanded_query
        if user_goal in goal_map and len(expanded_query.split()) <= 8:
            guideline_query = f"{expanded_query} {goal_map[user_goal]}"

        guidelines = cls.search(
            guideline_query,
            top_k=top_k_guidelines,
            doc_type="clinical_guideline",
            threshold=0.14,
            use_dense=use_dense,
        )
        foods = cls.search(
            expanded_query,
            top_k=top_k_foods,
            doc_type="food_nutrition",
            threshold=0.18,
            use_dense=use_dense,
        )

        sections: List[str] = []
        sources: List[Dict[str, Any]] = []

        if guidelines:
            g_lines = ["[Pedoman Gizi Klinis & Kemenkes RI yang Relevan]"]
            for idx, g in enumerate(guidelines, 1):
                src_label = g["metadata"].get("source", "Pedoman Gizi")
                g_lines.append(f"{idx}. {g['title']} ({src_label}): {g['content']}")
                sources.append(
                    {
                        "doc_key": g["doc_key"],
                        "doc_type": "clinical_guideline",
                        "title": g["title"],
                        "source": src_label,
                        "score": g["score"],
                        "retrieval_mode": g["retrieval_mode"],
                    }
                )
            sections.append("\n".join(g_lines))

        if foods:
            f_lines = ["[Data Komposisi Gizi Makanan Indonesia Terkait (per 100g)]"]
            for f_doc in foods:
                meta = f_doc["metadata"]
                f_lines.append(
                    f"- {f_doc['title']}: {meta.get('energy_100g', 0):.1f} kkal | "
                    f"Protein {meta.get('protein_100g', 0):.1f}g | "
                    f"Karbohidrat {meta.get('carbs_100g', 0):.1f}g | "
                    f"Lemak {meta.get('fat_100g', 0):.1f}g"
                )
                sources.append(
                    {
                        "doc_key": f_doc["doc_key"],
                        "doc_type": "food_nutrition",
                        "title": f_doc["title"],
                        "source": meta.get("source", "Basis Data Pangan Indonesia"),
                        "score": f_doc["score"],
                        "retrieval_mode": f_doc["retrieval_mode"],
                    }
                )
            sections.append("\n".join(f_lines))

        context_text = "\n\n".join(sections) if sections else "Tidak ada dokumen spesifik tambahan yang cocok."
        return {
            "context_text": context_text,
            "sources": sources,
            "guidelines_count": len(guidelines),
            "foods_count": len(foods),
        }

    @classmethod
    def retrieve_food_rag_context(
        cls,
        food_name: str,
        top_k: int = 5,
        use_dense: bool = True,
    ) -> Dict[str, Any]:
        """
        Retrieve nearest verified Indonesian food nutrition entries to ground
        food image portion estimation and LLM nutrition fallback.
        """
        clean_query = (food_name or "").replace("_", " ").strip()
        candidates: List[Dict[str, Any]] = []
        seen_names = set()

        # 1. High-precision character+word TF-IDF from NutritionRetrievalService
        ir_hits = NutritionRetrievalService.retrieve_top_k(clean_query, k=top_k, threshold=0.15)
        for hit in ir_hits:
            fname = hit["food_name"]
            if fname.lower() not in seen_names:
                seen_names.add(fname.lower())
                candidates.append(
                    {
                        "food_name": fname,
                        "energy_100g": hit["energy_100g"],
                        "protein_100g": hit["protein_100g"],
                        "carbs_100g": hit["carbs_100g"],
                        "fat_100g": hit["fat_100g"],
                        "score": hit["similarity_score"],
                    }
                )

        # 2. Hybrid semantic + lexical search from RAGService
        rag_hits = cls.search(
            clean_query,
            top_k=top_k,
            doc_type="food_nutrition",
            threshold=0.14,
            use_dense=use_dense,
        )
        for r_hit in rag_hits:
            meta = r_hit.get("metadata", {})
            fname = meta.get("food_name") or r_hit["title"]
            if fname.lower() not in seen_names:
                seen_names.add(fname.lower())
                candidates.append(
                    {
                        "food_name": fname,
                        "energy_100g": meta.get("energy_100g", 0.0),
                        "protein_100g": meta.get("protein_100g", 0.0),
                        "carbs_100g": meta.get("carbs_100g", 0.0),
                        "fat_100g": meta.get("fat_100g", 0.0),
                        "score": r_hit["score"],
                    }
                )

        candidates = candidates[:top_k]
        if candidates:
            lines = ["[REFERENSI PANGAN TERDEKAT DARI BASIS DATA GIZI INDONESIA (PER 100 GRAM)]"]
            for c in candidates:
                lines.append(
                    f"- {c['food_name']}: {c['energy_100g']:.1f} kkal, "
                    f"Protein {c['protein_100g']:.1f}g, Karbohidrat {c['carbs_100g']:.1f}g, Lemak {c['fat_100g']:.1f}g"
                )
            context_text = "\n".join(lines)
        else:
            context_text = ""

        return {
            "candidates": candidates,
            "context_text": context_text,
        }

    @classmethod
    def sync_to_pgvector(
        cls,
        batch_size: int = 90,
        save_local: bool = True,
        force_reembed: bool = False,
        max_new_embeddings: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Compute 768-dim Gemini embeddings for all RAG documents (reusing unchanged local cache),
        persist incremental local `.npz` checkpoints, and upsert rows into Supabase `public.rag_documents`.
        """
        if not cls._is_initialized and not cls.initialize():
            raise RuntimeError("Failed to initialize RAG corpus.")

        documents = cls._documents
        vectors_aligned = np.zeros((len(documents), EmbeddingService.EMBEDDING_DIM), dtype=np.float32)

        missing_indices: List[int] = []
        missing_texts: List[str] = []
        doc_hashes: List[str] = []

        for idx, doc in enumerate(documents):
            embed_input = f"{doc['title']}\n{doc['content']}"
            c_hash = cls._content_hash(embed_input)
            doc_hashes.append(c_hash)

            cached_entry = None if force_reembed else cls._dense_cache_map.get(doc["doc_key"])
            if cached_entry is not None and cached_entry[0] == c_hash:
                vectors_aligned[idx] = cached_entry[1]
            else:
                missing_indices.append(idx)
                missing_texts.append(embed_input)

        def _save_npz_checkpoint():
            if not save_local:
                return
            emb_path = cls._embeddings_path()
            os.makedirs(os.path.dirname(emb_path), exist_ok=True)
            saved_keys = []
            saved_hashes = []
            saved_vecs = []
            for d_idx, doc in enumerate(documents):
                entry = cls._dense_cache_map.get(doc["doc_key"])
                if entry is not None:
                    saved_keys.append(doc["doc_key"])
                    saved_hashes.append(entry[0])
                    saved_vecs.append(entry[1])
            if saved_keys:
                np.savez_compressed(
                    emb_path,
                    doc_keys=np.array(saved_keys),
                    content_hashes=np.array(saved_hashes),
                    embeddings=np.asarray(saved_vecs, dtype=np.float32),
                )

        if max_new_embeddings is not None and max_new_embeddings > 0:
            missing_indices = missing_indices[:max_new_embeddings]
            missing_texts = missing_texts[:max_new_embeddings]

        step = max(1, batch_size)
        if missing_texts:
            for chunk_start in range(0, len(missing_texts), step):
                c_indices = missing_indices[chunk_start : chunk_start + step]
                c_texts = missing_texts[chunk_start : chunk_start + step]
                new_vectors = EmbeddingService.embed_documents(c_texts, batch_size=step)
                if new_vectors is None or len(new_vectors) != len(c_texts):
                    _save_npz_checkpoint()
                    raise RuntimeError(
                        "Gagal membuat embedding dokumen via Gemini API. Pastikan GEMINI_API_KEY aktif."
                    )
                for idx, vec in zip(c_indices, new_vectors):
                    arr = np.asarray(vec, dtype=np.float32)
                    vectors_aligned[idx] = arr
                    cls._dense_cache_map[documents[idx]["doc_key"]] = (doc_hashes[idx], arr)
                _save_npz_checkpoint()

        cls._dense_matrix = vectors_aligned
        cls._embedded_doc_count = sum(1 for d in documents if d["doc_key"] in cls._dense_cache_map)
        _save_npz_checkpoint()

        upserted_count = 0
        pgvector_synced = False
        pgvector_error = None

        try:
            upsert_batch_size = min(100, max(10, batch_size))
            for start in range(0, len(documents), upsert_batch_size):
                rows = []
                for idx in range(start, min(len(documents), start + upsert_batch_size)):
                    doc = documents[idx]
                    has_vec = float(np.linalg.norm(vectors_aligned[idx])) > 0.0
                    rows.append(
                        {
                            "doc_key": doc["doc_key"],
                            "doc_type": doc["doc_type"],
                            "title": doc["title"],
                            "content": doc["content"],
                            "metadata": doc["metadata"],
                            "embedding": (
                                [round(float(x), 6) for x in vectors_aligned[idx].tolist()]
                                if has_vec
                                else None
                            ),
                        }
                    )
                supabase.upsert("rag_documents", rows, on_conflict="doc_key")
                upserted_count += len(rows)

            pgvector_synced = True
            cls._pgvector_available = True
            cls._pgvector_checked_at = time.monotonic()
        except Exception as exc:
            pgvector_error = str(exc)
            cls._pgvector_available = False
            cls._pgvector_checked_at = time.monotonic()
            logger.warning("[RAGService] Supabase pgvector upsert warning (local dense index active): %s", exc)

        return {
            "success": True,
            "total_documents": len(documents),
            "embedded_count": len(documents),
            "newly_embedded_count": len(missing_texts),
            "upserted_count": upserted_count,
            "pgvector_synced": pgvector_synced,
            "pgvector_error": pgvector_error,
            "local_cache_saved": save_local,
        }

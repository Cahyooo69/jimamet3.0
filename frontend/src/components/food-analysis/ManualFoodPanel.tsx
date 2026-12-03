"use client";

import { useState, useEffect, useCallback } from "react";
import { formatFoodLabel } from "@/lib/food-labels";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import {
  type CatalogFoodItem,
  type FoodValidationRequest,
  apiSearchFoodCatalog,
  apiListFoodRequests,
  apiCreateFoodRequest,
  apiDeleteFoodRequest,
} from "@/lib/api";

const POPULAR_FOOD_QUERIES = [
  "Nasi Putih",
  "Nasi Goreng",
  "Ayam Bakar",
  "Telur",
  "Tempe Mendoan",
  "Soto",
  "Bakso",
  "Rendang",
];

const inputClass =
  "w-full rounded-md border border-surface-high bg-surface-low px-3.5 py-2.5 text-sm text-on-surface outline-none transition-colors focus:border-primary focus:bg-surface-lowest focus:ring-2 focus:ring-primary/15 placeholder:text-outline";

interface ManualFoodPanelProps {
  selectedFoodId: string | null;
  onSelectFood: (item: CatalogFoodItem) => void;
}

export function ManualFoodPanel({ selectedFoodId, onSelectFood }: ManualFoodPanelProps) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CatalogFoodItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");

  const [requests, setRequests] = useState<FoodValidationRequest[]>([]);
  const [showMyRequests, setShowMyRequests] = useState(false);
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [reqName, setReqName] = useState("");
  const [reqNotes, setReqNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [reqFeedback, setReqFeedback] = useState("");
  const [reqError, setReqError] = useState("");

  const trimmedQuery = query.trim();
  const hasActiveSearch = trimmedQuery.length >= 2;
  const hasPendingRequests = requests.some((r) => r.status === "pending");

  const loadMyRequests = useCallback(async () => {
    try {
      const { ok, data } = await apiListFoodRequests();
      if (ok && Array.isArray(data?.items)) {
        setRequests(data.items);
      }
    } catch {
      // Non-blocking secondary list
    }
  }, []);

  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      void loadMyRequests();
    });
    return () => cancelAnimationFrame(rafId);
  }, [loadMyRequests]);

  useAutoRefresh(
    () => {
      void loadMyRequests();
    },
    10000,
    hasPendingRequests || showMyRequests
  );

  useEffect(() => {
    if (!hasActiveSearch) {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      setSearchError("");
      try {
        const { ok, data } = await apiSearchFoodCatalog(trimmedQuery, 15);
        if (cancelled) return;
        if (ok && Array.isArray(data?.results)) {
          setResults(data.results);
        } else {
          setSearchError(data?.error || "Gagal mencari katalog makanan.");
        }
      } catch {
        if (!cancelled) setSearchError("Tidak dapat terhubung ke server.");
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedQuery, hasActiveSearch]);

  const openRequestWithQuery = () => {
    setReqFeedback("");
    setReqError("");
    setReqName(trimmedQuery || reqName);
    setShowRequestForm(true);
  };

  const handleSubmitRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reqName.trim() || submitting) return;
    setSubmitting(true);
    setReqError("");
    setReqFeedback("");
    try {
      const { ok, data } = await apiCreateFoodRequest({
        food_name: reqName.trim(),
        request_notes: reqNotes.trim(),
      });
      if (ok) {
        setReqFeedback(`Pengajuan "${reqName.trim()}" terkirim dan sedang menunggu validasi Ahli Gizi.`);
        setReqName("");
        setReqNotes("");
        setShowRequestForm(false);
        setShowMyRequests(true);
        await loadMyRequests();
      } else {
        setReqError(data?.error || "Gagal mengirim pengajuan makanan.");
      }
    } catch {
      setReqError("Gagal terhubung ke server.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelRequest = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    setReqError("");
    try {
      const { ok, data } = await apiDeleteFoodRequest(id);
      if (!ok) {
        setReqError(data?.error || "Gagal menghapus pengajuan makanan.");
      }
      await loadMyRequests();
    } catch {
      setReqError("Gagal terhubung ke server.");
    } finally {
      setDeletingId(null);
    }
  };

  // Dedicated, distraction-free view when submitting a missing food to Ahli Gizi
  if (showRequestForm) {
    return (
      <div className="flex flex-col gap-4 rounded-xl border border-surface-high bg-surface-lowest p-5">
        <button
          type="button"
          onClick={() => setShowRequestForm(false)}
          className="self-start cursor-pointer text-xs font-semibold text-primary hover:underline"
        >
          &larr; Kembali ke Pencarian
        </button>

        <div>
          <h3 className="font-headline text-base font-bold text-on-surface">
            Ajukan Makanan ke Ahli Gizi
          </h3>
          <p className="mt-1 text-xs text-on-surface-variant">
            Ahli Gizi akan menghitung dan memvalidasi kandungan kalorinya agar muncul di katalog pencarian.
          </p>
        </div>

        <form className="flex flex-col gap-3.5" onSubmit={handleSubmitRequest}>
          {reqError && (
            <div className="rounded-md border border-error/25 bg-error-container px-3.5 py-2.5 text-xs font-medium text-error" role="alert">
              {reqError}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="req-food-name" className="text-xs font-semibold text-on-surface">
              Nama Makanan yang Diajukan *
            </label>
            <input
              id="req-food-name"
              type="text"
              required
              maxLength={120}
              placeholder="Contoh: Seblak Ceker Kuah Pedas"
              value={reqName}
              onChange={(e) => setReqName(e.target.value)}
              className={inputClass}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="req-food-notes" className="text-xs font-semibold text-on-surface">
              Takaran / Komposisi Singkat (Opsional)
            </label>
            <input
              id="req-food-notes"
              type="text"
              maxLength={300}
              placeholder="Contoh: 1 mangkuk sedang dengan kerupuk rebus dan 2 ceker"
              value={reqNotes}
              onChange={(e) => setReqNotes(e.target.value)}
              className={inputClass}
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full cursor-pointer rounded-md bg-primary py-2.5 px-4 font-headline text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container disabled:cursor-not-allowed disabled:opacity-55"
          >
            {submitting ? "Mengirim Pengajuan..." : "Kirim ke Ahli Gizi"}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-surface-high bg-surface-lowest p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor="manual-food-search" className="font-headline text-base font-bold text-on-surface">
          Cari Makanan di Katalog Gizi
        </label>
        {requests.length > 0 && (
          <button
            type="button"
            onClick={() => {
              const next = !showMyRequests;
              setShowMyRequests(next);
              if (next) void loadMyRequests();
            }}
            className="cursor-pointer rounded-md border border-primary/25 bg-primary-fixed/50 px-2.5 py-1 font-mono text-[11px] font-semibold text-primary transition-colors hover:bg-primary-fixed"
          >
            {showMyRequests ? "Tutup Pengajuan" : `Pengajuan Saya (${requests.length})`}
          </button>
        )}
      </div>

      <div>
        <input
          id="manual-food-search"
          type="search"
          placeholder="Ketik makanan yang Anda makan (contoh: Nasi Goreng, Soto)..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className={inputClass}
        />
      </div>

      {reqFeedback && (
        <div className="rounded-md border border-primary/20 bg-primary-fixed px-3.5 py-2.5 text-xs font-semibold text-primary" role="status">
          {reqFeedback}
        </div>
      )}

      {reqError && (
        <div className="rounded-md border border-error/25 bg-error-container px-3.5 py-2.5 text-xs font-medium text-error" role="alert">
          {reqError}
        </div>
      )}

      {showMyRequests && requests.length > 0 && (
        <div className="flex flex-col gap-2.5 rounded-lg border border-surface-high bg-surface-low p-3.5">
          <h4 className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">
            Status Pengajuan Makanan Saya
          </h4>
          {requests.map((r) => (
            <div
              key={r.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-surface-high bg-surface-lowest px-3 py-2.5"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate text-xs font-semibold text-on-surface">{r.food_name}</span>
                <span
                  className={`w-fit rounded-sm px-2 py-0.5 font-mono text-[10px] font-semibold ${
                    r.status === "approved"
                      ? "bg-primary-fixed text-primary"
                      : r.status === "pending"
                      ? "bg-[#fffbeb] text-[#b45309]"
                      : "bg-error-container text-error"
                  }`}
                >
                  {r.status === "approved"
                    ? `Tervalidasi (${Math.round((r.calories_100g * (r.serving_grams || 100)) / 100)} kkal / ${r.serving_grams || 100}g)`
                    : r.status === "pending"
                    ? "Menunggu Validasi Ahli Gizi"
                    : `Ditolak: ${r.rejection_reason || "Tidak memenuhi kriteria"}`}
                </span>
              </div>
              {r.status === "approved" ? (
                <button
                  type="button"
                  onClick={() => onSelectFood(r)}
                  className="cursor-pointer rounded-md bg-primary px-3 py-1 text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container"
                >
                  Pilih
                </button>
              ) : (
                <button
                  type="button"
                  disabled={deletingId === r.id}
                  onClick={() => handleCancelRequest(r.id)}
                  className="cursor-pointer rounded-md border border-error/25 bg-surface-lowest px-2.5 py-1 text-xs font-semibold text-error transition-colors hover:bg-error-container disabled:opacity-50"
                >
                  {deletingId === r.id ? "Menghapus..." : "Hapus"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {searchError && (
        <div className="rounded-md border border-error/25 bg-error-container px-3.5 py-2.5 text-xs font-medium text-error" role="alert">
          {searchError}
        </div>
      )}

      {!hasActiveSearch ? (
        <div className="flex flex-col gap-3 rounded-lg border border-dashed border-surface-high bg-surface-low/60 p-4">
          <p className="text-xs text-on-surface-variant">
            Ketik minimal 2 huruf, atau pilih cepat makanan populer di bawah:
          </p>
          <div className="flex flex-wrap gap-2">
            {POPULAR_FOOD_QUERIES.map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => setQuery(chip)}
                className="cursor-pointer rounded-full border border-surface-high bg-surface-lowest px-3 py-1 text-xs font-medium text-on-surface transition-colors hover:border-primary hover:bg-primary-fixed/40 hover:text-primary"
              >
                {chip}
              </button>
            ))}
          </div>
        </div>
      ) : searching ? (
        <div className="py-8 text-center text-xs text-outline">
          Mencari &ldquo;{trimmedQuery}&rdquo; di katalog gizi...
        </div>
      ) : results.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-surface-high bg-surface-low/60 p-6 text-center">
          <p className="text-xs text-on-surface-variant">
            <strong className="text-on-surface">&ldquo;{trimmedQuery}&rdquo;</strong> belum tersedia di katalog gizi saat ini.
          </p>
          <button
            type="button"
            onClick={openRequestWithQuery}
            className="cursor-pointer rounded-md bg-primary px-4 py-2 text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container"
          >
            Ajukan &ldquo;{trimmedQuery}&rdquo; ke Ahli Gizi
          </button>
        </div>
      ) : (
        <>
          <div className="flex max-h-[360px] flex-col gap-2 overflow-y-auto pr-1">
            {results.map((item) => {
              const active = selectedFoodId === item.id;
              const grams = Math.max(10, Math.round(item.serving_grams || 100));
              const scale = grams / 100;
              const servingCal = Math.round((Number(item.calories_100g) || 0) * scale);
              const prot = Math.round((Number(item.protein_100g) || 0) * scale * 10) / 10;
              const carbs = Math.round((Number(item.carbs_100g) || 0) * scale * 10) / 10;
              const fat = Math.round((Number(item.fat_100g) || 0) * scale * 10) / 10;

              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectFood(item)}
                  className={`flex w-full cursor-pointer flex-col gap-1.5 rounded-lg border p-3 text-left transition-all ${
                    active
                      ? "border-primary bg-primary-fixed/40 ring-2 ring-primary/20"
                      : "border-surface-high bg-surface-lowest hover:border-outline-variant hover:bg-surface-low"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-headline text-sm font-bold text-on-surface">
                      {formatFoodLabel(item.food_name)}
                    </span>
                    <span className="shrink-0 font-mono text-xs font-bold text-primary">
                      {servingCal} kkal · {grams}g
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    {item.source === "nutritionist" ? (
                      <span className="rounded-sm bg-primary-fixed px-2 py-0.5 font-mono text-[10px] font-semibold text-primary">
                        Tervalidasi Ahli Gizi
                      </span>
                    ) : (
                      <span className="rounded-sm bg-surface-low px-2 py-0.5 font-mono text-[10px] font-medium text-on-surface-variant">
                        Data Gizi Indonesia
                      </span>
                    )}
                    <span className="font-mono text-on-surface-variant">
                      P {prot}g · K {carbs}g · L {fat}g
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-surface-container pt-3">
            <span className="text-xs text-on-surface-variant">
              Hidangan spesifik yang Anda makan belum cocok?
            </span>
            <button
              type="button"
              onClick={openRequestWithQuery}
              className="cursor-pointer rounded-md border border-primary/30 bg-surface-lowest px-3 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary-fixed/50"
            >
              Ajukan Makanan Baru
            </button>
          </div>
        </>
      )}
    </div>
  );
}

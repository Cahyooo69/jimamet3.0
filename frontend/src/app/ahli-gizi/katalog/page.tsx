"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { type CatalogFoodItem, type FoodValidationRequest, apiListFoodRequests, apiCreateFoodRequest, apiUpdateFoodRequest, apiDeleteFoodRequest, apiSearchFoodCatalog } from "@/lib/api";
import { useAutoRefresh } from "@/lib/useAutoRefresh";

interface EditorState {
  mode: "create" | "review" | "edit";
  id?: string;
  requesterName?: string;
  requestNotes?: string;
  food_name: string;
  serving_grams: string;
  calories_100g: string;
  protein_100g: string;
  carbs_100g: string;
  fat_100g: string;
  fiber_100g: string;
  sugar_100g: string;
}

const EMPTY_EDITOR: EditorState = {
  mode: "create",
  food_name: "",
  serving_grams: "100",
  calories_100g: "",
  protein_100g: "0",
  carbs_100g: "0",
  fat_100g: "0",
  fiber_100g: "0",
  sugar_100g: "0"
};

const inputClass = "w-full rounded-md border border-surface-high bg-surface-low px-3 py-2 text-sm text-on-surface outline-none transition-colors focus:border-primary focus:bg-surface-lowest focus:ring-2 focus:ring-primary/15";

function formatDateTimeWib(iso?: string): string {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString("id-ID", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Jakarta"
    });
  } catch {
    return iso;
  }
}

export default function AhliGiziFoodCatalogPage() {
  const [tab, setTab] = useState<"pending" | "approved" | "rejected" | "search">("pending");
  const [items, setItems] = useState<FoodValidationRequest[]>([]);
  const [counts, setCounts] = useState({ pending: 0, approved: 0, rejected: 0, dataset: 539 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<CatalogFoodItem[]>([]);
  const [searching, setSearching] = useState(false);
  const reqIdRef = useRef(0);

  const loadItems = useCallback(async (silent = false) => {
    const reqId = ++reqIdRef.current;
    if (!silent) {
      setLoading(true);
      setError("");
    }
    try {
      const { ok, data } = await apiListFoodRequests();
      if (reqId !== reqIdRef.current) return;
      if (ok && Array.isArray(data?.items)) {
        setItems(data.items);
        if (data.counts) {
          setCounts({
            pending: Number(data.counts.pending) || 0,
            approved: Number(data.counts.approved) || 0,
            rejected: Number(data.counts.rejected) || 0,
            dataset: Number(data.counts.dataset) || 539
          });
        }
        if (silent) setError("");
      } else if (!silent) {
        setError(data?.error || "Gagal memuat data validasi makanan.");
      }
    } catch {
      if (!silent && reqId === reqIdRef.current) setError("Tidak dapat terhubung ke server.");
    } finally {
      if (!silent && reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      void loadItems(false);
    });
    return () => {
      cancelAnimationFrame(rafId);
      reqIdRef.current += 1;
    };
  }, [loadItems]);

  useAutoRefresh(() => {
    void loadItems(true);
  }, 10000);

  useEffect(() => {
    if (tab !== "search") return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const { ok, data } = await apiSearchFoodCatalog(searchQuery.trim(), 25);
        if (cancelled) return;
        if (ok && Array.isArray(data?.results)) {
          setSearchResults(data.results);
        } else {
          setError(data?.error || "Gagal mencari katalog gabungan.");
        }
      } catch {
        if (!cancelled) setError("Tidak dapat terhubung ke server.");
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tab, searchQuery]);

  const openEditorForItem = (item: FoodValidationRequest, mode: "review" | "edit") => {
    setFeedback("");
    setError("");
    setRejectReason("");
    setEditor({
      mode,
      id: item.id,
      requesterName: item.requester_name,
      requestNotes: item.request_notes,
      food_name: item.food_name,
      serving_grams: String(item.serving_grams || 100),
      calories_100g: item.calories_100g !== null && item.calories_100g !== undefined ? String(item.calories_100g) : "",
      protein_100g: String(item.protein_100g || 0),
      carbs_100g: String(item.carbs_100g || 0),
      fat_100g: String(item.fat_100g || 0),
      fiber_100g: String(item.fiber_100g || 0),
      sugar_100g: String(item.sugar_100g || 0)
    });
  };

  const handleSaveApproved = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editor || saving) return;

    if (!editor.food_name.trim() || editor.calories_100g.trim() === "") {
      setError("Nama makanan dan kalori per 100g wajib diisi.");
      return;
    }

    setSaving(true);
    setError("");
    try {
      const payload = {
        status: "approved",
        food_name: editor.food_name.trim(),
        serving_grams: editor.serving_grams,
        calories_100g: editor.calories_100g,
        protein_100g: editor.protein_100g,
        carbs_100g: editor.carbs_100g,
        fat_100g: editor.fat_100g,
        fiber_100g: editor.fiber_100g,
        sugar_100g: editor.sugar_100g
      };

      const res = editor.mode === "create" ? await apiCreateFoodRequest(payload) : await apiUpdateFoodRequest(editor.id as string, payload);

      if (res.ok) {
        setFeedback(`Data gizi "${editor.food_name.trim()}" berhasil divalidasi dan diterbitkan ke katalog.`);
        setEditor(null);
        await loadItems(true);
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        setError(res.data?.error || "Gagal menyimpan validasi makanan.");
      }
    } catch {
      setError("Gagal terhubung ke server saat menyimpan validasi.");
    } finally {
      setSaving(false);
    }
  };

  const handleReject = async () => {
    if (!editor?.id || saving) return;
    setSaving(true);
    setError("");
    try {
      const res = await apiUpdateFoodRequest(editor.id, {
        status: "rejected",
        rejection_reason: rejectReason.trim() || "Nama makanan kurang spesifik untuk divalidasi."
      });
      if (res.ok) {
        setFeedback(`Pengajuan "${editor.food_name}" telah ditolak.`);
        setEditor(null);
        setRejectReason("");
        await loadItems(true);
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        setError(res.data?.error || "Gagal menolak pengajuan makanan.");
      }
    } catch {
      setError("Gagal terhubung ke server.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: FoodValidationRequest) => {
    if (deletingId) return;
    if (!window.confirm(`Hapus "${item.food_name}" dari daftar?`)) return;
    setDeletingId(item.id);
    setError("");
    try {
      const { ok, data } = await apiDeleteFoodRequest(item.id);
      if (ok) {
        await loadItems(true);
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        setError(data?.error || "Gagal menghapus data makanan.");
      }
    } catch {
      setError("Gagal terhubung ke server.");
    } finally {
      setDeletingId(null);
    }
  };

  const filteredItems = items.filter((i) => i.status === tab);

  return (
    <div className="flex flex-col gap-6">
      {/* ── Page Header ── */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-surface-high pb-5">
        <div>
          <span className="mb-1.5 block font-mono text-[11px] font-semibold uppercase tracking-widest text-primary">KATALOG PANGAN TERVALIDASI</span>
          <h1 className="font-headline text-[26px] font-bold tracking-[-0.03em] text-on-surface">Validasi &amp; Katalog Gizi Makanan</h1>
          <p className="mt-1 text-sm text-on-surface-variant">Validasi permintaan makanan dari pasien atau tambahkan data kalori tervalidasi untuk pencarian manual.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void loadItems(false)}
            disabled={loading}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-surface-high bg-surface-lowest px-3.5 py-2 font-mono text-xs font-medium text-on-surface-variant transition-colors hover:border-outline-variant hover:text-on-surface disabled:opacity-50">
            <svg className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
            Refresh
          </button>

          <button
            type="button"
            onClick={() => {
              setFeedback("");
              setError("");
              setEditor({ ...EMPTY_EDITOR });
            }}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-primary px-4 py-2 font-headline text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container">
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            Tambah Makanan Tervalidasi
          </button>
        </div>
      </div>

      {/* ── Banners ── */}
      {error && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-error/25 bg-error-container px-4 py-3 text-xs font-medium text-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => void loadItems(false)} className="cursor-pointer rounded-md border border-error/30 bg-surface-lowest px-3 py-1 font-mono text-[11px] font-semibold text-error transition-colors hover:bg-error hover:text-white">
            Muat Ulang
          </button>
        </div>
      )}

      {feedback && (
        <div className="rounded-lg border border-primary/20 bg-primary-fixed px-4 py-3 text-xs font-semibold text-primary" role="status">
          {feedback}
        </div>
      )}

      {/* ── Stat Summary Grid ── */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <div className="rounded-xl border border-surface-high bg-surface-lowest p-4">
          <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">Menunggu Validasi</div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-[#b45309]">{loading ? "-" : counts.pending}</div>
        </div>
        <div className="rounded-xl border border-surface-high bg-surface-lowest p-4">
          <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">Tervalidasi Ahli Gizi</div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-primary">{loading ? "-" : counts.approved}</div>
        </div>
        <div className="rounded-xl border border-surface-high bg-surface-lowest p-4">
          <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">Dataset Dasar</div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-macro-fat">{counts.dataset}</div>
        </div>
        <div className="rounded-xl border border-surface-high bg-surface-lowest p-4">
          <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-outline">Ditolak</div>
          <div className="mt-1.5 font-mono text-2xl font-bold text-on-surface-variant">{loading ? "-" : counts.rejected}</div>
        </div>
      </div>

      {/* ── Editor Modal/Card ── */}
      {editor && (
        <form onSubmit={handleSaveApproved} className="flex flex-col gap-5 rounded-xl border border-primary/30 bg-surface-lowest p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-surface-container pb-4">
            <div>
              <h2 className="font-headline text-lg font-bold text-on-surface">{editor.mode === "create" ? "Tambah Makanan Tervalidasi Baru" : editor.mode === "review" ? `Validasi Pengajuan: ${editor.food_name}` : `Perbarui Gizi: ${editor.food_name}`}</h2>
              <p className="mt-0.5 text-xs text-on-surface-variant">Isi kandungan gizi per 100 gram hidangan agar kalkulasi porsi pasien akurat.</p>
            </div>
            <button type="button" onClick={() => setEditor(null)} className="cursor-pointer rounded-md border border-surface-high bg-surface-low px-3 py-1.5 text-xs font-semibold text-on-surface-variant transition-colors hover:bg-surface-high hover:text-on-surface">
              Tutup
            </button>
          </div>

          {editor.requesterName && (
            <div className="rounded-lg border border-primary/20 bg-primary-fixed/40 px-4 py-2.5 text-xs text-on-surface">
              <strong className="font-semibold text-primary">Diajukan oleh {editor.requesterName}</strong>
              {editor.requestNotes ? ` · Catatan pasien: "${editor.requestNotes}"` : ""}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1.5 sm:col-span-2 lg:col-span-4">
              <label htmlFor="vf-name" className="text-xs font-semibold text-on-surface">
                Nama Makanan *
              </label>
              <input id="vf-name" type="text" required maxLength={120} value={editor.food_name} onChange={(e) => setEditor({ ...editor, food_name: e.target.value })} placeholder="Contoh: Soto Ayam Ambengan" className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-serving" className="text-xs font-semibold text-on-surface">
                Porsi Standar (g) *
              </label>
              <input id="vf-serving" type="number" min={10} max={2000} step="1" required value={editor.serving_grams} onChange={(e) => setEditor({ ...editor, serving_grams: e.target.value })} className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-cal" className="text-xs font-semibold text-on-surface">
                Kalori / 100g (kkal) *
              </label>
              <input id="vf-cal" type="number" min={0} max={900} step="0.1" required value={editor.calories_100g} onChange={(e) => setEditor({ ...editor, calories_100g: e.target.value })} placeholder="Contoh: 145" className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-prot" className="text-xs font-semibold text-on-surface">
                Protein / 100g (g)
              </label>
              <input id="vf-prot" type="number" min={0} max={100} step="0.1" value={editor.protein_100g} onChange={(e) => setEditor({ ...editor, protein_100g: e.target.value })} className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-carb" className="text-xs font-semibold text-on-surface">
                Karbohidrat / 100g (g)
              </label>
              <input id="vf-carb" type="number" min={0} max={100} step="0.1" value={editor.carbs_100g} onChange={(e) => setEditor({ ...editor, carbs_100g: e.target.value })} className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-fat" className="text-xs font-semibold text-on-surface">
                Lemak / 100g (g)
              </label>
              <input id="vf-fat" type="number" min={0} max={100} step="0.1" value={editor.fat_100g} onChange={(e) => setEditor({ ...editor, fat_100g: e.target.value })} className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-fib" className="text-xs font-semibold text-on-surface">
                Serat / 100g (g)
              </label>
              <input id="vf-fib" type="number" min={0} max={100} step="0.1" value={editor.fiber_100g} onChange={(e) => setEditor({ ...editor, fiber_100g: e.target.value })} className={inputClass} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="vf-sug" className="text-xs font-semibold text-on-surface">
                Gula / 100g (g)
              </label>
              <input id="vf-sug" type="number" min={0} max={100} step="0.1" value={editor.sugar_100g} onChange={(e) => setEditor({ ...editor, sugar_100g: e.target.value })} className={inputClass} />
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-1">
            <button type="submit" disabled={saving} className="cursor-pointer rounded-md bg-primary px-5 py-2.5 font-headline text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container disabled:cursor-not-allowed disabled:opacity-55">
              {saving ? "Menyimpan..." : "Validasi & Terbitkan ke Katalog"}
            </button>
          </div>

          {editor.mode === "review" && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-error/25 bg-error-container/40 p-3.5">
              <label htmlFor="vf-reject" className="text-xs font-semibold text-error">
                Alasan Penolakan:
              </label>
              <input
                id="vf-reject"
                type="text"
                maxLength={300}
                placeholder="Opsional, mis. nama makanan terlalu umum"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                className="min-w-50 flex-1 rounded-md border border-error/25 bg-surface-lowest px-3 py-1.5 text-xs text-on-surface outline-none focus:border-error"
              />
              <button type="button" disabled={saving} onClick={handleReject} className="cursor-pointer rounded-md border border-error/30 bg-surface-lowest px-3.5 py-1.5 text-xs font-semibold text-error transition-colors hover:bg-error hover:text-white disabled:opacity-55">
                Tolak Pengajuan
              </button>
            </div>
          )}
        </form>
      )}

      {/* ── Filter Tabs ── */}
      <div className="flex flex-wrap gap-2 border-b border-surface-container pb-3">
        {(
          [
            { key: "pending", label: `Menunggu Validasi (${counts.pending})` },
            { key: "approved", label: `Katalog Ahli Gizi (${counts.approved})` },
            { key: "rejected", label: `Ditolak (${counts.rejected})` },
            { key: "search", label: "Cek Katalog Gabungan" }
          ] as const
        ).map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className={`cursor-pointer rounded-md px-3.5 py-1.5 text-xs font-semibold transition-all ${tab === t.key ? "bg-primary text-on-primary shadow-xs" : "bg-surface-low text-on-surface-variant hover:bg-surface-high hover:text-on-surface"}`}>
            {t.label}
          </button>
        ))}
      </div>

      {/* ── Main Content Card ── */}
      <div className="rounded-xl border border-surface-high bg-surface-lowest p-5">
        {tab === "search" ? (
          <div className="flex flex-col gap-4">
            <div>
              <input type="search" aria-label="Cari di katalog gabungan" placeholder="Ketik nama makanan untuk mengecek hasil pencarian pasien..." value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} className={inputClass} />
            </div>

            {searching ? (
              <div className="py-10 text-center text-xs text-outline">Mencari katalog makanan...</div>
            ) : searchResults.length === 0 ? (
              <div className="py-10 text-center text-xs text-outline">Tidak ada makanan yang cocok dengan kata kunci tersebut.</div>
            ) : (
              <div className="divide-y divide-surface-container">
                {searchResults.map((food) => (
                  <div key={food.id} className="flex flex-wrap items-center justify-between gap-3 py-3.5">
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-headline text-sm font-bold text-on-surface">{food.food_name}</span>
                        <span className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-semibold ${food.source === "nutritionist" ? "bg-primary-fixed text-primary" : "bg-[#e6f2f4] text-macro-fat"}`}>
                          {food.source === "nutritionist" ? `Tervalidasi: ${food.validated_by}` : "Dataset Gizi Terkurasi"}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 font-mono text-[11px] text-on-surface-variant">
                        <span className="rounded-sm bg-surface-low px-2 py-0.5 font-semibold text-on-surface">{food.calories_100g} kkal / 100g</span>
                        <span className="rounded-sm bg-surface-low px-2 py-0.5">P: {food.protein_100g}g</span>
                        <span className="rounded-sm bg-surface-low px-2 py-0.5">K: {food.carbs_100g}g</span>
                        <span className="rounded-sm bg-surface-low px-2 py-0.5">L: {food.fat_100g}g</span>
                        <span className="rounded-sm bg-surface-low px-2 py-0.5">Porsi standar: {food.serving_grams}g</span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : loading ? (
          <div className="py-10 text-center text-xs text-outline">Memuat daftar makanan...</div>
        ) : filteredItems.length === 0 ? (
          <div className="py-10 text-center text-xs text-on-surface-variant">
            {tab === "pending" ? "Belum ada pengajuan makanan baru dari pasien." : tab === "approved" ? "Belum ada makanan kustom yang ditambahkan Ahli Gizi. Gunakan tombol Tambah Makanan Tervalidasi di atas." : "Tidak ada pengajuan yang ditolak."}
          </div>
        ) : (
          <div className="divide-y divide-surface-container">
            {filteredItems.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-4 py-4 first:pt-1 last:pb-1">
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-headline text-sm font-bold text-on-surface">{item.food_name}</span>
                    <span className={`rounded-md px-2.5 py-0.5 font-mono text-[10px] font-semibold ${item.status === "approved" ? "bg-primary-fixed text-primary" : item.status === "pending" ? "bg-[#fffbeb] text-[#b45309]" : "bg-error-container text-error"}`}>
                      {item.status === "approved" ? `Tervalidasi: ${item.validated_by}` : item.status === "pending" ? "Menunggu Validasi" : "Ditolak"}
                    </span>
                  </div>

                  {item.status === "approved" && (
                    <div className="flex flex-wrap gap-1.5 font-mono text-[11px] text-on-surface-variant">
                      <span className="rounded-sm bg-surface-low px-2 py-0.5 font-semibold text-on-surface">{item.calories_100g} kkal / 100g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">P: {item.protein_100g}g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">K: {item.carbs_100g}g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">L: {item.fat_100g}g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">Serat: {item.fiber_100g}g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">Gula: {item.sugar_100g}g</span>
                      <span className="rounded-sm bg-surface-low px-2 py-0.5">Porsi: {item.serving_grams}g</span>
                    </div>
                  )}

                  <div className="font-mono text-[11px] text-outline">
                    {item.requester_name ? `Diajukan oleh ${item.requester_name} · ` : ""}
                    {formatDateTimeWib(item.created_at)}
                    {item.request_notes ? ` · Catatan: "${item.request_notes}"` : ""}
                    {item.status === "rejected" && item.rejection_reason ? ` · Alasan ditolak: ${item.rejection_reason}` : ""}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openEditorForItem(item, item.status === "pending" ? "review" : "edit")}
                    className={`cursor-pointer rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                      item.status === "pending" ? "bg-primary text-on-primary hover:bg-primary-container" : "border border-surface-high bg-surface-low text-on-surface-variant hover:bg-surface-high hover:text-on-surface"
                    }`}>
                    {item.status === "pending" ? "Isi & Validasi" : "Edit"}
                  </button>
                  <button
                    type="button"
                    aria-label={`Hapus ${item.food_name}`}
                    disabled={deletingId === item.id}
                    onClick={() => handleDelete(item)}
                    className="flex cursor-pointer items-center justify-center rounded-md p-1.5 text-outline transition-colors hover:bg-error-container hover:text-error disabled:opacity-50">
                    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

"use client";

import { useState, useMemo, useCallback } from "react";
import { useRouter } from "next/navigation";
import { apiDeleteConsultation, apiGetMe, apiListConsultations, apiUpdateConsultation } from "@/lib/api";

export type ConsultationStatus = "pending" | "active" | "completed" | "cancelled";
export type ConsultationFilter = "semua" | ConsultationStatus;

export interface ConsultationItem {
  id: string;
  user_id?: string;
  full_name?: string;
  coach_message?: string;
  nutritionist_notes?: string;
  status: ConsultationStatus;
  handled_by?: string;
  handled_by_id?: string;
  created_at: string;
}

export interface CurrentNutritionist {
  id?: string;
  username?: string;
  full_name?: string;
}

function isOwnedByOtherNutritionist(
  item: ConsultationItem,
  me: CurrentNutritionist | null | undefined
): boolean {
  if (!me) return false;
  const handlerId = (item.handled_by_id || "").trim();
  const handlerName = (item.handled_by || "").trim().toLowerCase();
  if (!handlerId && !handlerName) return false;
  if (handlerId) {
    return me.id ? handlerId !== String(me.id) : true;
  }
  const myNames = new Set(
    [me.full_name, me.username]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim().toLowerCase())
  );
  return !myNames.has(handlerName);
}

function getEffectiveStatus(item: ConsultationItem): ConsultationStatus {
  if (item.status === "pending" && item.handled_by?.trim()) {
    return "active";
  }
  return item.status || "pending";
}

const statusStyle: Record<ConsultationStatus, { bg: string; color: string; label: string }> = {
  pending: { bg: "rgba(217, 130, 43, 0.12)", color: "#d9822b", label: "Menunggu Penanganan" },
  active: { bg: "rgba(43, 111, 119, 0.12)", color: "#2b6f77", label: "Sedang Ditangani" },
  completed: { bg: "rgba(20, 54, 37, 0.12)", color: "#143625", label: "Selesai Ditangani" },
  cancelled: { bg: "rgba(110, 120, 112, 0.12)", color: "#6e7870", label: "Dibatalkan" }
};

function formatDate(iso: string) {
  try {
    return new Date(iso).toLocaleDateString("id-ID", {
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

export function ConsultationListView({
  initialConsultations,
  initialFilter = "semua",
  currentNutritionist = null,
}: {
  initialConsultations: ConsultationItem[];
  initialFilter?: ConsultationFilter;
  currentNutritionist?: CurrentNutritionist | null;
}) {
  const router = useRouter();
  const [items, setItems] = useState<ConsultationItem[]>(initialConsultations);
  const [filter, setFilter] = useState<ConsultationFilter>(initialFilter);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleRefresh = useCallback(async () => {
    setLoading(true);
    try {
      const { ok, data } = await apiListConsultations();
      if (ok && Array.isArray(data)) {
        setItems(data);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const handleTakeOver = useCallback(
    async (item: ConsultationItem, e: React.MouseEvent) => {
      e.stopPropagation();
      setBusyId(item.id);
      try {
        const { ok: meOk, data: me } = await apiGetMe();
        const nutritionistName = meOk && me ? me.full_name || me.username : "Ahli Gizi";
        const { ok, data } = await apiUpdateConsultation(item.id, {
          status: "active",
          handled_by: nutritionistName
        });
        if (ok) {
          const effectiveHandler = data?.handled_by || nutritionistName;
          setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: "active", handled_by: effectiveHandler } : i)));
          window.dispatchEvent(new Event("ag-badges-refresh"));
          router.push(`/ahli-gizi/pasien/${item.id}`);
        } else {
          alert(data?.error || "Gagal mengambil alih konsultasi.");
        }
      } finally {
        setBusyId(null);
      }
    },
    [router]
  );

  const handleQuickStatus = useCallback(async (id: string, nextStatus: "completed" | "cancelled", e: React.MouseEvent) => {
    e.stopPropagation();
    const promptMsg = nextStatus === "completed" ? "Tandai sesi konsultasi ini sebagai SELESAI?" : "Apakah Anda yakin ingin MEMBATALKAN sesi konsultasi ini?";
    if (!confirm(promptMsg)) return;

    setBusyId(id);
    try {
      const { ok, data } = await apiUpdateConsultation(id, { status: nextStatus });
      if (ok) {
        setItems((prev) => prev.map((i) => (i.id === id ? { ...i, status: nextStatus } : i)));
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        alert(data?.error || "Gagal memperbarui status konsultasi.");
      }
    } finally {
      setBusyId(null);
    }
  }, []);

  const handleDelete = useCallback(async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("Apakah Anda yakin ingin menghapus data konsultasi ini beserta seluruh chatnya?")) return;

    setBusyId(id);
    try {
      const { ok, data } = await apiDeleteConsultation(id);
      if (ok) {
        setItems((prev) => prev.filter((i) => i.id !== id));
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        alert(data?.error || "Gagal menghapus konsultasi.");
      }
    } finally {
      setBusyId(null);
    }
  }, []);

  const counts = useMemo(() => {
    const c = { pending: 0, active: 0, completed: 0, cancelled: 0 };
    for (const item of items) {
      c[getEffectiveStatus(item)] += 1;
    }
    return c;
  }, [items]);

  const displayed = useMemo(
    () =>
      items.filter((i) => {
        if (filter === "semua") return true;
        return getEffectiveStatus(i) === filter;
      }),
    [items, filter]
  );

  const filterLabels: Record<ConsultationFilter, string> = {
    semua: `Semua (${items.length})`,
    pending: `Menunggu (${counts.pending})`,
    active: `Ditangani (${counts.active})`,
    completed: `Selesai (${counts.completed})`,
    cancelled: `Dibatalkan (${counts.cancelled})`
  };

  return (
    <div>
      {/* ── Page Header ── */}
      <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <span className="mb-1.5 block font-mono text-[11px] font-semibold uppercase tracking-widest text-primary">ANTREAN RUJUKAN KLINIS</span>
          <h1 className="font-headline text-[26px] font-bold tracking-[-0.03em] text-on-surface">Daftar Konsultasi & Medical Q&A</h1>
          <p className="mt-1 text-sm text-on-surface-variant">Pemeriksaan riwayat makanan, pencatatan klinis, dan komunikasi dua arah bersama pasien rujukan.</p>
        </div>
        <div className="flex items-center gap-2.5">
          <button
            onClick={handleRefresh}
            disabled={loading}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-surface-high bg-surface-lowest px-3.5 py-2 font-mono text-xs font-medium text-on-surface-variant transition-colors hover:border-outline-variant hover:text-on-surface disabled:opacity-50">
            <svg className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
            Sinkronkan
          </button>
        </div>
      </div>

      {/* ── Filter Tabs ── */}
      <div className="mb-5 flex flex-wrap gap-2 border-b border-surface-container pb-3">
        {(["semua", "pending", "active", "completed", "cancelled"] as ConsultationFilter[]).map((tab) => (
          <button key={tab} onClick={() => setFilter(tab)} className={`cursor-pointer rounded-md px-3.5 py-1.5 text-xs font-semibold transition-all ${filter === tab ? "bg-primary text-on-primary shadow-xs" : "bg-surface-low text-on-surface-variant hover:bg-surface-high hover:text-on-surface"}`}>
            {filterLabels[tab]}
          </button>
        ))}
      </div>

      {/* ── Consultation Table / List ── */}
      {displayed.length === 0 ? (
        <div className="rounded-xl border border-dashed border-surface-high bg-surface-lowest p-12 text-center">
          <svg className="mx-auto mb-2.5 h-10 w-10 text-outline-variant" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
            <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
          </svg>
          <div className="font-headline text-[15px] font-bold text-on-surface">Tidak ada antrean konsultasi</div>
          <p className="mt-1 text-xs text-on-surface-variant">{filter === "semua" ? "Belum ada pasien yang dirujuk ke portal ahli gizi." : `Tidak ditemukan konsultasi pada filter "${filterLabels[filter]}".`}</p>
        </div>
      ) : (
        <div className="rounded-xl border border-surface-high bg-surface-lowest p-6">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-headline text-[17px] font-bold tracking-[-0.02em] text-on-surface">Daftar Rujukan Pasien ({displayed.length})</h2>
          </div>
          <div className="flex flex-col">
            {displayed.map((item) => {
              const effStatus = getEffectiveStatus(item);
              const baseStyle = statusStyle[effStatus];
              const badgeLabel = effStatus === "active" && item.handled_by ? `Ditangani: ${item.handled_by}` : baseStyle.label;
              const isBusy = busyId === item.id;
              const lockedByOther = isOwnedByOtherNutritionist(item, currentNutritionist);

              return (
                <div
                  key={item.id}
                  onClick={() => {
                    if (!lockedByOther) router.push(`/ahli-gizi/pasien/${item.id}`);
                  }}
                  className={`flex flex-wrap items-center justify-between gap-4 rounded-lg border-b border-surface-container px-2 py-4 transition-colors last:border-b-0 ${
                    lockedByOther ? "opacity-75 cursor-not-allowed bg-surface-low/40" : "hover:bg-surface-low cursor-pointer"
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-4">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/8 font-headline text-base font-bold text-primary">{item.full_name?.[0]?.toUpperCase() ?? "P"}</div>

                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                        <span className="font-headline text-sm font-bold text-on-surface">{item.full_name || "Pasien"}</span>
                        <span className="font-mono text-[11px] text-outline">{formatDate(item.created_at)}</span>
                      </div>
                      <div className="mb-2 truncate text-[13px] leading-normal text-on-surface-variant">{item.coach_message || "Rujukan pemeriksaan gizi lanjutan"}</div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-block rounded-md px-2.5 py-0.5 font-mono text-[11px] font-semibold" style={{ background: baseStyle.bg, color: baseStyle.color }}>
                          {badgeLabel}
                        </span>
                        {lockedByOther && (
                          <span className="inline-block rounded-md bg-surface-high px-2 py-0.5 font-mono text-[10px] font-semibold text-on-surface-variant">
                            Terkunci (Ahli Gizi Lain)
                          </span>
                        )}
                        {item.nutritionist_notes?.trim() && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-surface-low px-2 py-0.5 font-mono text-[10px] font-medium text-on-surface-variant border border-surface-high">
                            <svg className="w-3 h-3 text-primary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                              <polyline points="14 2 14 8 20 8" />
                            </svg>
                            Ada Catatan Klinis
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ── Direct Status Actions ── */}
                  {!lockedByOther && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {effStatus === "pending" && (
                        <>
                          <button onClick={(e) => handleTakeOver(item, e)} disabled={isBusy} className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container disabled:opacity-50">
                            Tangani
                          </button>
                          <button
                            onClick={(e) => handleQuickStatus(item.id, "cancelled", e)}
                            disabled={isBusy}
                            className="cursor-pointer rounded-md border border-surface-high bg-surface-lowest px-2.5 py-1.5 text-xs font-semibold text-on-surface-variant transition-colors hover:border-error/30 hover:bg-error-container hover:text-error disabled:opacity-50">
                            Batalkan
                          </button>
                        </>
                      )}

                      {effStatus === "active" && (
                        <>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              router.push(`/ahli-gizi/pasien/${item.id}`);
                            }}
                            className="cursor-pointer rounded-md bg-macro-fat px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90">
                            Lanjutkan Chat
                          </button>
                          <button onClick={(e) => handleQuickStatus(item.id, "completed", e)} disabled={isBusy} className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary transition-colors hover:bg-primary-container disabled:opacity-50">
                            Selesaikan
                          </button>
                          <button
                            onClick={(e) => handleQuickStatus(item.id, "cancelled", e)}
                            disabled={isBusy}
                            className="cursor-pointer rounded-md border border-surface-high bg-surface-lowest px-2.5 py-1.5 text-xs font-semibold text-on-surface-variant transition-colors hover:border-error/30 hover:bg-error-container hover:text-error disabled:opacity-50">
                            Batalkan
                          </button>
                        </>
                      )}

                      {(effStatus === "completed" || effStatus === "cancelled") && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            router.push(`/ahli-gizi/pasien/${item.id}`);
                          }}
                          className="cursor-pointer rounded-md border border-surface-high bg-surface-low px-2.5 py-1.5 text-xs font-semibold text-on-surface-variant transition-colors hover:bg-surface-high hover:text-on-surface">
                          Lihat Detail
                        </button>
                      )}

                      <button onClick={(e) => handleDelete(item.id, e)} disabled={isBusy} title="Hapus Konsultasi" className="flex cursor-pointer items-center justify-center rounded-md p-1.5 text-outline transition-colors hover:bg-error-container hover:text-error disabled:opacity-50">
                        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        </svg>
                      </button>
                      <svg className="w-4 h-4 text-outline shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

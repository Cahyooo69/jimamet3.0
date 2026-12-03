"use client";

import { useState, useEffect, useCallback, useMemo, useRef, FormEvent } from "react";
import { useRouter } from "next/navigation";
import {
  apiListChat,
  apiSendChat,
  apiEditChat,
  apiMarkChatStatus,
  apiDeleteChat,
  apiUpdateConsultation,
  apiGetMe,
  apiGetWsToken,
  getWsConsultationUrl,
} from "@/lib/api";
import { MessageStatus, generateTempId, mergeMessageStatus } from "@/lib/coach-utils";
import { PatientDetailHeader } from "./PatientDetailHeader";
import { PatientProfileSidebar } from "./PatientProfileSidebar";
import { PatientFoodLogSidebar } from "./PatientFoodLogSidebar";
import { PatientChatArea } from "./PatientChatArea";

export interface ChatMsg {
  id: string;
  sender: "user" | "nutritionist";
  message: string;
  sent_at: string;
  edited_at?: string | null;
  status?: MessageStatus;
}

export interface PatientProfile {
  full_name?: string;
  email?: string;
  age?: number;
  weight?: number;
  height?: number;
  gender?: string;
  activity_level?: string;
  goal?: string;
  daily_calorie_target?: number;
}

export interface FoodRecord {
  id: string;
  food_name: string;
  calories: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  recorded_at: string;
}

function formatDateShort(iso: string) {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString("id-ID", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Jakarta"
    });
  } catch {
    return iso;
  }
}

const activityLabels: Record<string, string> = {
  sedentary: "Sedentari",
  light: "Ringan",
  moderate: "Moderat",
  active: "Aktif",
  veryActive: "Sangat Aktif"
};

const goalLabels: Record<string, string> = {
  lose: "Reduksi Massa",
  maintain: "Pemeliharaan",
  gain: "Surplus Anabolik"
};

interface PatientDetailClientProps {
  consultationId: string;
  initialProfile: PatientProfile | null;
  initialFoodHistory: FoodRecord[];
  initialFoodHistoryError?: boolean;
  initialStatus: string;
  initialHandledBy?: string;
  initialCoachMessage?: string;
  initialCatatan: string;
  initialChat: ChatMsg[];
}

export function PatientDetailClient({
  consultationId,
  initialProfile,
  initialFoodHistory,
  initialFoodHistoryError = false,
  initialStatus,
  initialHandledBy = "",
  initialCoachMessage = "",
  initialCatatan,
  initialChat
}: PatientDetailClientProps) {
  const router = useRouter();
  const profile = initialProfile;
  const foodHistory = initialFoodHistory;
  const [chatMsgs, setChatMsgs] = useState<ChatMsg[]>(initialChat);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"profile" | "food">("profile");
  const [consultationStatus, setConsultationStatus] = useState<string>(initialStatus);
  const [handledBy, setHandledBy] = useState<string>(initialHandledBy);
  const [catatan, setCatatan] = useState(initialCatatan);
  const [savingCatatan, setSavingCatatan] = useState(false);
  const [catatanSavedMsg, setCatatanSavedMsg] = useState("");
  const [infoPanelOpen, setInfoPanelOpen] = useState(true);
  const [infoPanelWidth, setInfoPanelWidth] = useState(350);
  const [isResizingInfo, setIsResizingInfo] = useState(false);
  const [evictedMessage, setEvictedMessage] = useState("");

  const chatEndRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wsPingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wsReconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsRetryAttemptRef = useRef(0);
  const wsHasConnectedOnceRef = useRef(false);
  const wsGenRef = useRef(0);
  const statusRef = useRef(consultationStatus);
  statusRef.current = consultationStatus;
  const initialUnreadRef = useRef(
    initialChat.some((m) => m.sender === "user" && m.status !== "read")
  );
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const draggingInfoRef = useRef(false);

  const handleInfoResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    draggingInfoRef.current = true;
    setIsResizingInfo(true);

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!draggingInfoRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      const rawWidth = moveEvent.clientX - rect.left;
      const clamped = Math.min(540, Math.max(280, rawWidth));
      setInfoPanelWidth(clamped);
    };

    const onMouseUp = () => {
      draggingInfoRef.current = false;
      setIsResizingInfo(false);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
  }, []);

  const notifyReceipt = useCallback(
    (status: "delivered" | "read", messageIds?: string[]) => {
      // Backend REST endpoint persists status and broadcasts message_status via Channels
      apiMarkChatStatus(consultationId, status, messageIds).catch(() => {});
    },
    [consultationId]
  );

  // WebSocket Live Updates with bounded reconnect and backfill
  const connectWebSocket = useCallback(async () => {
    const myGen = ++wsGenRef.current;
    if (wsReconnectRef.current) {
      clearTimeout(wsReconnectRef.current);
      wsReconnectRef.current = null;
    }
    if (wsPingRef.current) {
      clearInterval(wsPingRef.current);
      wsPingRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.close();
      wsRef.current = null;
    }

    const scheduleReconnect = () => {
      if (myGen !== wsGenRef.current) return;
      const attempt = wsRetryAttemptRef.current;
      const delayMs = Math.min(15_000, 2_000 * Math.pow(2, attempt));
      wsRetryAttemptRef.current = Math.min(attempt + 1, 4);
      wsReconnectRef.current = setTimeout(() => {
        if (myGen === wsGenRef.current) {
          void connectWebSocket();
        }
      }, delayMs);
    };

    let wsToken = "";
    try {
      const fetchedToken = await apiGetWsToken();
      if (myGen !== wsGenRef.current) return;
      if (!fetchedToken) {
        scheduleReconnect();
        return;
      }
      wsToken = fetchedToken;
    } catch (err) {
      console.error("WS token error", err);
      scheduleReconnect();
      return;
    }

    if (myGen !== wsGenRef.current) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(getWsConsultationUrl(consultationId, wsToken));
    } catch (err) {
      console.error("WS init error", err);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      if (wsRef.current !== ws) {
        ws.close();
        return;
      }
      wsRetryAttemptRef.current = 0;
      if (wsHasConnectedOnceRef.current) {
        // Backfill messages missed while disconnected
        apiListChat(consultationId)
          .then(({ ok, data }) => {
            if (ok && Array.isArray(data) && myGen === wsGenRef.current) {
              setChatMsgs(data as ChatMsg[]);
            }
          })
          .catch(() => {});
      }
      wsHasConnectedOnceRef.current = true;
      if (wsPingRef.current) clearInterval(wsPingRef.current);
      wsPingRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        }
      }, 25_000);
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === "pong") return;
        if (data.type === "chat_message") {
          const isVisible =
            typeof document === "undefined" || document.visibilityState === "visible";
          const isOwnedActive = statusRef.current === "active";

          setChatMsgs((prev) => {
            const matchIdx = prev.findIndex(
              (m) =>
                (data.id && m.id === data.id) ||
                (data.client_temp_id && m.id === data.client_temp_id) ||
                (m.status === "pending" &&
                  m.sender === data.sender &&
                  m.message === data.message)
            );
            const incomingStatus: MessageStatus =
              data.sender === "nutritionist"
                ? data.status || "sent"
                : isOwnedActive && isVisible
                  ? "read"
                  : "delivered";

            if (matchIdx !== -1) {
              return prev.map((m, i) =>
                i === matchIdx
                  ? {
                      ...m,
                      id: data.id || m.id,
                      sent_at: data.sent_at || m.sent_at,
                      status: mergeMessageStatus(m.status, incomingStatus),
                    }
                  : m
              );
            }

            return [
              ...prev,
              {
                id: data.id || `ws-${Date.now()}`,
                sender: data.sender,
                message: data.message,
                sent_at: data.sent_at || new Date().toISOString(),
                status: incomingStatus,
              },
            ];
          });

          if (data.sender === "user" && isOwnedActive) {
            const msgIds = data.id ? [data.id] : undefined;
            notifyReceipt(isVisible ? "read" : "delivered", msgIds);
          }
        } else if (data.type === "message_status") {
          const idSet =
            Array.isArray(data.message_ids) && data.message_ids.length > 0
              ? new Set<string>(data.message_ids)
              : null;
          setChatMsgs((prev) =>
            prev.map((m) => {
              if (m.sender !== data.target_sender) return m;
              if (idSet && !idSet.has(m.id)) return m;
              return { ...m, status: mergeMessageStatus(m.status, data.status) };
            })
          );
        } else if (data.type === "chat_edited") {
          if (data.id) {
            setChatMsgs((prev) =>
              prev.map((m) =>
                m.id === data.id
                  ? {
                      ...m,
                      message: data.message,
                      edited_at: data.edited_at || new Date().toISOString(),
                    }
                  : m
              )
            );
          }
        } else if (data.type === "chat_deleted") {
          if (data.id) {
            setChatMsgs((prev) => prev.filter((m) => m.id !== data.id));
          }
        } else if (
          data.type === "consultation_updated" ||
          data.type === "consultation_update"
        ) {
          if (data.status) setConsultationStatus(data.status);
          if (data.handled_by !== undefined) setHandledBy(data.handled_by || "");
          if (data.nutritionist_notes !== undefined) setCatatan(data.nutritionist_notes || "");
        }
      } catch (e) {
        console.error("WS Parse error", e);
      }
    };

    ws.onclose = (ev) => {
      if (wsRef.current !== ws) return;
      if (wsPingRef.current) {
        clearInterval(wsPingRef.current);
        wsPingRef.current = null;
      }
      if (ev.code === 4401) {
        router.replace("/login?role=ahli_gizi");
        return;
      }
      if (ev.code === 4403) {
        setEvictedMessage("Konsultasi ini baru saja diambil alih oleh Ahli Gizi lain.");
        return;
      }
      if (ev.code === 4404) {
        setEvictedMessage("Konsultasi ini telah dihapus.");
        return;
      }
      scheduleReconnect();
    };

    ws.onerror = () => {
      if (wsRef.current !== ws) return;
    };

    wsRef.current = ws;
  }, [consultationId, notifyReceipt, router]);

  useEffect(() => {
    void connectWebSocket();
    // Only mark patient messages as read once consultation is claimed/active
    if (statusRef.current === "active" && initialUnreadRef.current) {
      apiMarkChatStatus(consultationId, "read")
        .then(({ ok }) => {
          if (ok) {
            setChatMsgs((prev) =>
              prev.map((m) => (m.sender === "user" ? { ...m, status: "read" } : m))
            );
          }
        })
        .catch(() => {});
    }
    return () => {
      wsGenRef.current += 1;
      if (wsReconnectRef.current) {
        clearTimeout(wsReconnectRef.current);
        wsReconnectRef.current = null;
      }
      if (wsPingRef.current) {
        clearInterval(wsPingRef.current);
        wsPingRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onclose = null;
        wsRef.current.onerror = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [connectWebSocket, consultationId]);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === "visible" && statusRef.current === "active") {
        const hasUnread = chatMsgs.some(
          (m) => m.sender === "user" && m.status !== "read"
        );
        if (hasUnread) {
          setChatMsgs((prev) =>
            prev.map((m) => (m.sender === "user" ? { ...m, status: "read" } : m))
          );
          notifyReceipt("read");
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [chatMsgs, notifyReceipt]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMsgs]);

  const handleSend = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!chatInput.trim() || chatSending) return;

      const text = chatInput.trim();
      const tempId = generateTempId("pending");
      const nowIso = new Date().toISOString();

      setChatSending(true);
      setChatInput("");
      setChatMsgs((prev) => [
        ...prev,
        {
          id: tempId,
          sender: "nutritionist",
          message: text,
          sent_at: nowIso,
          status: "pending",
        },
      ]);

      try {
        const { ok, data } = await apiSendChat(consultationId, text);
        if (ok) {
          const realId = data?.id || generateTempId("sent");
          const sentAt = data?.sent_at || nowIso;
          setChatMsgs((prev) => {
            const hasReal = prev.some((m) => m.id === realId);
            if (hasReal) {
              return prev.filter((m) => m.id !== tempId);
            }
            return prev.map((m) =>
              m.id === tempId
                ? {
                    ...m,
                    id: realId,
                    sent_at: sentAt,
                    status: mergeMessageStatus(m.status, data?.status || "sent"),
                  }
                : m
            );
          });
        } else {
          setChatMsgs((prev) =>
            prev.map((m) => (m.id === tempId ? { ...m, status: "failed" } : m))
          );
          alert(data?.error || "Gagal mengirim pesan chat.");
        }
      } catch (e) {
        console.error(e);
        setChatMsgs((prev) =>
          prev.map((m) => (m.id === tempId ? { ...m, status: "failed" } : m))
        );
      } finally {
        setChatSending(false);
      }
    },
    [chatInput, chatSending, consultationId]
  );

  const handleEditMsg = useCallback(
    async (msgId: string, newText: string): Promise<boolean> => {
      const trimmed = newText.trim();
      if (!trimmed) return false;
      try {
        const { ok, data } = await apiEditChat(msgId, trimmed);
        if (!ok) {
          alert(data?.error || "Gagal mengedit pesan.");
          return false;
        }
        const editedAt = data?.edited_at || new Date().toISOString();
        setChatMsgs((prev) =>
          prev.map((m) =>
            m.id === msgId
              ? { ...m, message: data?.message || trimmed, edited_at: editedAt }
              : m
          )
        );
        return true;
      } catch (e) {
        console.error(e);
        alert("Terjadi kesalahan saat mengedit pesan.");
        return false;
      }
    },
    []
  );

  const handleDeleteMsg = useCallback(
    async (msgId: string) => {
      if (!confirm("Hapus pesan ini?")) return;
      try {
        const { ok, data } = await apiDeleteChat(msgId);
        if (ok) {
          setChatMsgs((prev) => prev.filter((m) => m.id !== msgId));
        } else {
          alert(data?.error || "Gagal menghapus pesan.");
        }
      } catch (e) {
        console.error(e);
        alert("Terjadi kesalahan saat menghapus pesan.");
      }
    },
    []
  );

  const handleSaveCatatan = useCallback(async () => {
    setSavingCatatan(true);
    setCatatanSavedMsg("");
    try {
      const { ok, data } = await apiUpdateConsultation(consultationId, {
        nutritionist_notes: catatan
      });
      if (ok) {
        if (data?.status) setConsultationStatus(data.status);
        if (data?.handled_by) setHandledBy(data.handled_by);
        setCatatanSavedMsg("Catatan klinis tersimpan & disinkronkan ke pasien.");
        setTimeout(() => setCatatanSavedMsg(""), 3500);
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        alert(data?.error || data?.detail || "Gagal menyimpan catatan.");
      }
    } catch {
      alert("Terjadi kesalahan jaringan saat menyimpan catatan.");
    } finally {
      setSavingCatatan(false);
    }
  }, [consultationId, catatan]);

  const handleTangani = useCallback(async () => {
    try {
      const { ok: meOk, data: me } = await apiGetMe();
      const nutritionistName = meOk && me ? me.full_name || me.username : "Ahli Gizi";

      const { ok, data } = await apiUpdateConsultation(consultationId, {
        status: "active",
        handled_by: nutritionistName
      });
      if (ok) {
        setConsultationStatus("active");
        setHandledBy(data?.handled_by || nutritionistName);
        if (data?.welcome_message?.id) {
          const wm = data.welcome_message;
          setChatMsgs((prev) =>
            prev.some((m) => m.id === wm.id)
              ? prev
              : [
                  ...prev,
                  {
                    id: wm.id,
                    sender: wm.sender || "nutritionist",
                    message: wm.message,
                    sent_at: wm.sent_at || new Date().toISOString(),
                    status: wm.status || "sent",
                  },
                ]
          );
        }
        // Mark any unread patient messages as read upon claiming the consultation
        notifyReceipt("read");
        setChatMsgs((prev) =>
          prev.map((m) => (m.sender === "user" ? { ...m, status: "read" } : m))
        );
        window.dispatchEvent(new Event("ag-badges-refresh"));
      } else {
        alert(data?.error || data?.detail || "Gagal mengambil alih konsultasi.");
      }
    } catch {
      alert("Terjadi kesalahan jaringan saat mengambil alih konsultasi.");
    }
  }, [consultationId, notifyReceipt]);

  const handleComplete = useCallback(async () => {
    if (!confirm("Tandai konsultasi ini sebagai SELESAI?")) return;
    try {
      const { ok, data } = await apiUpdateConsultation(consultationId, {
        status: "completed",
        nutritionist_notes: catatan
      });
      if (ok) {
        setConsultationStatus("completed");
        window.dispatchEvent(new Event("ag-badges-refresh"));
        router.push("/ahli-gizi/pasien");
        router.refresh();
      } else {
        alert(data?.error || data?.detail || "Gagal menyelesaikan konsultasi.");
      }
    } catch {
      alert("Terjadi kesalahan jaringan saat menyelesaikan konsultasi.");
    }
  }, [consultationId, catatan, router]);

  const handleCancel = useCallback(async () => {
    if (!confirm("Batalkan sesi konsultasi ini?")) return;
    try {
      const { ok, data } = await apiUpdateConsultation(consultationId, {
        status: "cancelled",
        nutritionist_notes: catatan
      });
      if (ok) {
        setConsultationStatus("cancelled");
        window.dispatchEvent(new Event("ag-badges-refresh"));
        router.push("/ahli-gizi/pasien");
        router.refresh();
      } else {
        alert(data?.error || data?.detail || "Gagal membatalkan konsultasi.");
      }
    } catch {
      alert("Terjadi kesalahan jaringan saat membatalkan konsultasi.");
    }
  }, [consultationId, catatan, router]);

  const bmiInfo = useMemo(() => {
    if (profile?.weight && profile?.height) {
      const hMeter = profile.height / 100;
      return (profile.weight / (hMeter * hMeter)).toFixed(1);
    }
    return null;
  }, [profile?.weight, profile?.height]);

  if (evictedMessage) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-surface-high bg-surface-lowest p-8 text-center">
        <h2 className="font-headline text-lg font-bold text-on-surface">Sesi Tidak Lagi Tersedia</h2>
        <p className="mt-2 text-sm text-on-surface-variant">{evictedMessage}</p>
        <button
          onClick={() => {
            router.push("/ahli-gizi/pasien");
            router.refresh();
          }}
          className="mt-5 cursor-pointer rounded-md bg-primary px-4 py-2 text-xs font-semibold text-on-primary hover:bg-primary-container"
        >
          Kembali ke Antrean Konsultasi
        </button>
      </div>
    );
  }

  return (
    <div
      ref={splitContainerRef}
      style={{ "--info-width": `${infoPanelWidth}px` } as React.CSSProperties}
      className="flex h-[calc(100vh-48px)] min-h-130 overflow-hidden rounded-xl border border-surface-high bg-surface-lowest max-[1100px]:h-auto max-[1100px]:flex-col"
    >
      {/* ── Left Sidebar: Patient Profile & History ── */}
      {infoPanelOpen && (
        <>
          <aside className="flex shrink-0 flex-col border-r border-surface-high bg-surface-lowest min-[1101px]:w-(--info-width) max-[1100px]:w-full max-[1100px]:border-r-0 max-[1100px]:border-b">
            <PatientDetailHeader
              consultationStatus={consultationStatus}
              onClosePanel={() => setInfoPanelOpen(false)}
            />

            {/* Tab Toggle */}
            <div className="flex border-b border-surface-container bg-surface-low">
              <button onClick={() => setSidebarTab("profile")} className={`flex-1 py-2.5 text-center text-xs font-semibold transition-colors cursor-pointer ${sidebarTab === "profile" ? "border-b-2 border-primary bg-surface-lowest text-primary" : "text-on-surface-variant hover:text-on-surface"}`}>
                Profil Pasien
              </button>
              <button onClick={() => setSidebarTab("food")} className={`flex-1 py-2.5 text-center text-xs font-semibold transition-colors cursor-pointer ${sidebarTab === "food" ? "border-b-2 border-primary bg-surface-lowest text-primary" : "text-on-surface-variant hover:text-on-surface"}`}>
                Log Makanan ({foodHistory.length})
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {sidebarTab === "profile" ? (
                <PatientProfileSidebar
                  profile={profile}
                  bmiInfo={bmiInfo}
                  catatan={catatan}
                  savingCatatan={savingCatatan}
                  catatanSavedMsg={catatanSavedMsg}
                  activityLabels={activityLabels}
                  goalLabels={goalLabels}
                  onCatatanChange={setCatatan}
                  onSaveCatatan={handleSaveCatatan}
                />
              ) : (
                <PatientFoodLogSidebar
                  foodHistory={foodHistory}
                  foodHistoryError={initialFoodHistoryError}
                  formatDateShort={formatDateShort}
                />
              )}
            </div>
          </aside>

          {/* Desktop Resize Handle for Patient Info Panel */}
          <div
            onMouseDown={handleInfoResizeStart}
            title="Geser untuk mengatur lebar panel informasi pasien"
            className={`hidden min-[1101px]:flex w-1.5 shrink-0 cursor-col-resize items-center justify-center transition-colors group ${
              isResizingInfo ? "bg-primary/25" : "bg-transparent hover:bg-primary/15"
            }`}
          >
            <span
              className={`h-10 w-0.5 rounded-full transition-colors ${
                isResizingInfo ? "bg-primary" : "bg-outline-variant/60 group-hover:bg-primary"
              }`}
            />
          </div>
        </>
      )}

      {/* ── Right: Live Chat ── */}
      <PatientChatArea
        patientName={profile?.full_name || "Pasien"}
        handledBy={handledBy}
        coachMessage={initialCoachMessage}
        chatMsgs={chatMsgs}
        chatInput={chatInput}
        chatSending={chatSending}
        consultationStatus={consultationStatus}
        chatEndRef={chatEndRef}
        infoPanelOpen={infoPanelOpen}
        onOpenInfoPanel={() => setInfoPanelOpen(true)}
        onChatInputChange={setChatInput}
        onEditMsg={handleEditMsg}
        onDeleteMsg={handleDeleteMsg}
        onTangani={handleTangani}
        onComplete={handleComplete}
        onCancel={handleCancel}
        onSend={handleSend}
      />
    </div>
  );
}

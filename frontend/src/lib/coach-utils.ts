export interface CoachSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface RagSource {
  doc_key: string;
  doc_type: "food_nutrition" | "clinical_guideline";
  title: string;
  source: string;
  score: number;
  retrieval_mode?: string;
}

export type MessageStatus = "pending" | "sent" | "delivered" | "read" | "failed";

const STATUS_RANK: Record<MessageStatus, number> = {
  failed: 0,
  pending: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

export function mergeMessageStatus(
  current?: MessageStatus,
  incoming?: MessageStatus
): MessageStatus {
  if (!incoming) return current || "sent";
  if (!current) return incoming;
  return STATUS_RANK[incoming] >= STATUS_RANK[current] ? incoming : current;
}

export interface ChatMessage {
  id: string;
  session_id: string;
  sender: "user" | "ai";
  message: string;
  needs_consultation: boolean;
  sent_at: string;
  status?: MessageStatus;
  rag_sources?: RagSource[];
}

export interface Consultation {
  id: string;
  user_id: string;
  coach_message: string;
  nutritionist_notes?: string;
  status: "pending" | "active" | "completed" | "cancelled";
  handled_by?: string;
  created_at: string;
}

export function getEffectiveConsultationStatus(
  c: Pick<Consultation, "status" | "handled_by">
): "pending" | "active" | "completed" | "cancelled" {
  if (c.status === "pending" && c.handled_by?.trim()) {
    return "active";
  }
  return c.status || "pending";
}

export interface ConsultationChat {
  id: string;
  consultation_id: string;
  sender: "user" | "nutritionist";
  message: string;
  sent_at: string;
  edited_at?: string | null;
  status?: MessageStatus;
}

export const EDIT_WINDOW_MS = 15 * 60 * 1000;

export function canEditMessage(sentAt: string, nowMs: number = Date.now()): boolean {
  if (!sentAt) return false;
  const sentMs = new Date(sentAt).getTime();
  if (Number.isNaN(sentMs)) return false;
  return nowMs - sentMs < EDIT_WINDOW_MS;
}

export type ViewMode = "coach" | "consultation";

const WIB_TIMEZONE = "Asia/Jakarta";

function getWibDateKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: WIB_TIMEZONE }).format(date);
}

export function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: WIB_TIMEZONE,
    });
  } catch {
    return "";
  }
}

export function formatChatDateLabel(iso: string, nowMs: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";

  const todayKey = getWibDateKey(new Date(nowMs));
  const msgKey = getWibDateKey(d);
  const todayUtc = Date.parse(`${todayKey}T00:00:00Z`);
  const msgUtc = Date.parse(`${msgKey}T00:00:00Z`);
  const diffDays = Math.round((todayUtc - msgUtc) / 86_400_000);

  if (diffDays === 0) return "Hari Ini";
  if (diffDays === 1) return "Kemarin";
  if (diffDays >= 2 && diffDays <= 6) {
    return d.toLocaleDateString("id-ID", { weekday: "long", timeZone: WIB_TIMEZONE });
  }
  return d.toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: WIB_TIMEZONE,
  });
}

export interface MessageDateGroup<T> {
  key: string;
  label: string;
  items: T[];
}

export function groupMessagesByDate<T extends { sent_at: string }>(
  messages: T[],
  nowMs: number = Date.now()
): MessageDateGroup<T>[] {
  const groups: MessageDateGroup<T>[] = [];
  const byKey = new Map<string, MessageDateGroup<T>>();

  for (const msg of messages) {
    const d = new Date(msg.sent_at);
    const isValid = !Number.isNaN(d.getTime());
    const key = isValid ? getWibDateKey(d) : "unknown";

    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        label: isValid ? formatChatDateLabel(msg.sent_at, nowMs) : "Lainnya",
        items: [],
      };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(msg);
  }

  return groups;
}

export function formatRelativeTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    const diffMs = Math.max(0, now.getTime() - d.getTime());
    const diffMins = Math.round(diffMs / 60000);
    const diffHours = Math.round(diffMins / 60);
    const diffDays = Math.round(diffHours / 24);

    if (diffMins < 60) return `${diffMins || 1}m lalu`;
    if (diffHours < 24) return `${diffHours}j lalu`;
    if (diffDays === 1) return "Kemarin";
    return `${diffDays}h lalu`;
  } catch {
    return "";
  }
}

export const quickReplies = [
  "Evaluasi rasio makronutrisi hari ini",
  "Rekomendasi menu makan malam tinggi protein",
  "Strategi defisit kalori berkelanjutan",
  "Saya memiliki keluhan pencernaan / klinis",
];

export const statusLabels: Record<string, { label: string; color: string }> = {
  pending: { label: "Menunggu", color: "#d9822b" },
  active: { label: "Ditangani", color: "#2b6f77" },
  completed: { label: "Selesai", color: "#143625" },
  cancelled: { label: "Dibatalkan", color: "#6f7771" },
};

export function generateTempId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

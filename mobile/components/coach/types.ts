import Colors from '@/constants/Colors';

export const MAX_CONSULTATION_CHAT_LENGTH = 4000;
export const WS_HEARTBEAT_INTERVAL_MS = 25000;
export const POLLING_FALLBACK_INTERVAL_MS = 4000;

export interface CoachSessionItem {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface MessageItem {
  id: string;
  sender: 'user' | 'ai';
  message: string;
  needs_consultation?: boolean;
  sent_at?: string;
}

export interface ConsultationItem {
  id: string;
  coach_message: string;
  status: 'pending' | 'active' | 'completed' | 'cancelled';
  handled_by?: string;
  nutritionist_notes?: string;
  created_at: string;
}

export interface ConsultationChatMessage {
  id: string;
  sender: 'user' | 'nutritionist';
  message: string;
  sent_at: string;
  status?: 'pending' | 'sent' | 'delivered' | 'read';
  edited_at?: string | null;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '');
}

function truncateAtWordBoundary(text: string, maxLen: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  let slice = chars.slice(0, maxLen).join('');
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxLen * 0.6)) {
    slice = slice.slice(0, lastSpace);
  }
  return `${slice.replace(/[.,;:\s]+$/, '')}...`;
}

function stripLeadingGreeting(text: string): string {
  const cleaned = text
    .replace(/^(?:halo|hai|hey|hi)[!.,\s]*(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*)*/iu, '')
    .trim();
  return cleaned || text.trim();
}

export function buildReferralMessage(userComplaint: string | undefined, aiReply: string): string {
  const cleanUser = stripMarkdownInline(userComplaint || '').replace(/\s+/g, ' ').trim();
  const cleanAi = stripLeadingGreeting(
    stripMarkdownInline(aiReply || '').replace(/\s+/g, ' ').trim()
  );
  if (cleanUser) {
    return `Keluhan pasien: ${truncateAtWordBoundary(cleanUser, 500)}\nRingkasan NutriCoach: ${truncateAtWordBoundary(cleanAi, 600)}`;
  }
  return `Rujukan NutriCoach: ${truncateAtWordBoundary(cleanAi, 800)}`;
}

const CONSULTATION_INTENT_RE =
  /\b(?:ahli gizi|nutritionist|nutrisionis|dokter gizi|dietisien|dietitian|konsultasi|konsul|rujuk|rujukan|chat (?:dengan |sama )?ahli|ngobrol (?:dengan |sama )?ahli|hubungi ahli|bicara (?:dengan |sama )?ahli|berbicara dengan ahli)\b/i;

const MANUAL_TAB_VERB_RE =
  /\b(?:buka|membuka|masuk ke|pilih|memilih|gunakan|menggunakan|pakai|memakai|akses|mengakses|kunjungi|menuju|klik|tekan|lewat|melalui)\s+(?:tab|menu|fitur|halaman)\s+["“'*[\]]*Konsultasi Ahli Gizi["”'*[\]]*/gi;
const MANUAL_TAB_PREP_RE =
  /\b(?:di|pada)\s+(?:tab|menu|fitur|halaman)\s+["“'*[\]]*Konsultasi Ahli Gizi["”'*[\]]*/gi;
const MANUAL_TAB_PLAIN_RE =
  /\b(?:tab|menu|fitur|halaman)\s+["“'*[\]]*Konsultasi Ahli Gizi["”'*[\]]*/gi;

export function hasConsultationIntent(userMessage?: string, aiReply?: string): boolean {
  if (userMessage && CONSULTATION_INTENT_RE.test(userMessage)) return true;
  if (aiReply && MANUAL_TAB_PLAIN_RE.test(aiReply)) {
    MANUAL_TAB_PLAIN_RE.lastIndex = 0;
    return true;
  }
  MANUAL_TAB_PLAIN_RE.lastIndex = 0;
  return false;
}

export function sanitizeCoachReply(reply: string): string {
  if (!reply) return reply;
  return reply
    .replace(MANUAL_TAB_VERB_RE, 'tekan tombol "Chat dengan Ahli Gizi" di bawah ini')
    .replace(MANUAL_TAB_PREP_RE, 'melalui tombol "Chat dengan Ahli Gizi" di bawah ini')
    .replace(MANUAL_TAB_PLAIN_RE, 'tombol "Chat dengan Ahli Gizi" di bawah ini');
}

export function formatConsultationPreview(raw?: string): string {
  if (!raw) return 'Konsultasi rujukan NutriCoach AI';
  let text = raw.replace(/\r\n/g, '\n').trim();
  // Clean legacy third-person boilerplate prefix and dangling quotes
  text = text.replace(/^Pasien membutuhkan konsultasi[\s\S]*?Konteks:\s*/i, '');
  text = text.replace(/^["']+/, '').replace(/["']+$/, '').trim();
  text = stripMarkdownInline(text);
  text = text
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  text = stripLeadingGreeting(text);
  return text || 'Konsultasi rujukan NutriCoach AI';
}

export function formatTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jakarta',
    });
  } catch {
    return '';
  }
}

export function formatDateTimeWib(iso?: string): string {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    const dateStr = d.toLocaleDateString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Jakarta',
    });
    const timeStr = d.toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Asia/Jakarta',
    });
    return `${dateStr}, ${timeStr}`;
  } catch {
    return '-';
  }
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diffMs = Math.max(0, Date.now() - d.getTime());
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffMins < 1) return 'Baru saja';
    if (diffMins < 60) return `${diffMins}m lalu`;
    if (diffHours < 24) return `${diffHours}j lalu`;
    if (diffDays === 1) return 'Kemarin';
    return `${diffDays}h lalu`;
  } catch {
    return '';
  }
}

export function getConsultationStatusMeta(c: Pick<ConsultationItem, 'status' | 'handled_by'>) {
  if (c.status === 'completed') {
    return { label: 'Selesai', color: Colors.primary, bg: Colors.primaryLight, isClosed: true };
  }
  if (c.status === 'cancelled') {
    return { label: 'Dibatalkan', color: Colors.textMuted, bg: Colors.surface, isClosed: true };
  }
  if (c.handled_by) {
    return { label: 'Sedang Ditangani', color: Colors.info, bg: Colors.infoContainer, isClosed: false };
  }
  return { label: 'Menunggu Balasan', color: Colors.warning, bg: Colors.warningContainer, isClosed: false };
}

import { cookies, headers as nextHeaders } from "next/headers";
import { DJANGO_API, readPortalToken } from "@/app/api/auth/_cookies";
import { buildTrustedProxyHeaders } from "@/lib/proxy-guard.mjs";

type PortalRole = "user" | "ahli_gizi";

export interface ServerApiResult<T> {
  ok: boolean;
  data: T | null;
  status: number;
  error?: string;
}

/**
 * Server-side API fetcher for Server Components.
 * Reads the per-portal HttpOnly auth cookie (auth_token_user or auth_token_ag)
 * and calls Django directly.
 */
export async function serverApiFetch<T>(
  endpoint: string,
  options: RequestInit = {},
  portal: PortalRole | null = null
): Promise<ServerApiResult<T>> {
  try {
    const [cookieStore, incomingHeaders] = await Promise.all([cookies(), nextHeaders()]);
    const token = readPortalToken(cookieStore, portal);

    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const url = `${DJANGO_API}${cleanEndpoint}`;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...buildTrustedProxyHeaders({ headers: incomingHeaders, url: "" }),
      ...(options.headers as Record<string, string>),
    };

    if (token) {
      headers["Authorization"] = `Token ${token}`;
    }

    const res = await fetch(url, {
      ...options,
      headers,
      cache: options.cache || "no-store",
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 204) {
      return { ok: true, data: null, status: 204 };
    }

    if (!res.ok) {
      return { ok: false, data: null, status: res.status, error: `HTTP ${res.status}` };
    }

    const data = await res.json();
    return { ok: true, data, status: res.status };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : "Network error";
    return { ok: false, data: null, status: 500, error: errorMsg };
  }
}

// ── Specialized Server-side Fetchers ──

export async function getServerMe(portal: PortalRole = "user") {
  return serverApiFetch<{
    id: string;
    username: string;
    email: string;
    full_name?: string;
    role?: string;
    specialization?: string;
    spesialisasi?: string;
  }>("/auth/me/", {}, portal);
}

export async function getServerProfile() {
  return serverApiFetch<{
    full_name?: string;
    email?: string;
    username?: string;
    age?: number;
    weight?: number;
    height?: number;
    gender?: "male" | "female";
    activity_level?: string;
    goal?: string;
    target_calories?: number;
    daily_calorie_target?: number;
    is_profile_completed?: boolean;
  }>("/profile/", {}, "user");
}

export async function getServerDashboardSummary() {
  return serverApiFetch<{
    total_calories: number;
    target_calories: number;
    target_protein?: number;
    target_carbs?: number;
    target_fat?: number;
    target_fiber?: number;
    total_protein: number;
    total_carbs: number;
    total_fat: number;
    total_fiber?: number;
    meals: Array<{
      id?: string | number;
      food_name?: string;
      nama_makanan?: string;
      recorded_at?: string;
      tanggal?: string;
      calories?: number;
      kalori?: number;
    }>;
    weekly_data: Array<{ date: string; calories: number }>;
  }>("/dashboard/summary/", {}, "user");
}

export async function getServerFoodRecords() {
  return serverApiFetch<Array<{
    id: string;
    food_name?: string;
    nama_makanan?: string;
    recorded_at?: string;
    tanggal?: string;
    calories?: number;
    kalori?: number;
    protein?: number;
    carbs?: number;
    karbohidrat?: number;
    fat?: number;
    lemak?: number;
    fiber?: number;
    sugar?: number;
    image?: string;
    gambar_url?: string;
  }>>("/food/", {}, "user");
}

export async function getServerConsultations(portal: PortalRole = "ahli_gizi") {
  return serverApiFetch<Array<{
    id: string;
    user_id?: string;
    full_name?: string;
    email?: string;
    coach_message?: string;
    nutritionist_notes?: string;
    status: "pending" | "active" | "completed" | "cancelled";
    handled_by?: string;
    handled_by_id?: string;
    created_at: string;
    unread_count?: number;
  }>>("/consultations/", {}, portal);
}

export async function getServerPatientDetails(
  consultationId: string,
  portal: PortalRole = "ahli_gizi"
) {
  return serverApiFetch<{
    profile: {
      full_name?: string;
      email?: string;
      age?: number;
      weight?: number;
      height?: number;
      gender?: string;
      activity_level?: string;
      goal?: string;
      daily_calorie_target?: number;
      target_calories?: number;
    } | null;
    food_history: Array<{
      id: string;
      food_name?: string;
      recorded_at?: string;
      calories?: number;
      protein?: number;
      carbs?: number;
      fat?: number;
      fiber?: number;
      sugar?: number;
    }>;
    food_history_error?: boolean;
    consultation: {
      id: string;
      coach_message?: string;
      status: "pending" | "active" | "completed" | "cancelled";
      handled_by?: string;
      handled_by_id?: string;
      nutritionist_notes?: string;
      created_at: string;
    } | null;
  }>(`/consultations/${encodeURIComponent(consultationId)}/patient/`, {}, portal);
}

export async function getServerChat(
  consultationId: string,
  portal: PortalRole = "ahli_gizi"
) {
  return serverApiFetch<Array<{
    id: string;
    consultation_id?: string;
    sender: "user" | "nutritionist";
    message: string;
    status?: "pending" | "sent" | "delivered" | "read";
    read_at?: string | null;
    edited_at?: string | null;
    sent_at?: string;
  }>>(`/consultations/${encodeURIComponent(consultationId)}/chat/`, {}, portal);
}

export async function getServerCoachSessions() {
  return serverApiFetch<Array<{
    id: string;
    title: string;
    created_at: string;
    updated_at: string;
  }>>("/coach/sessions/", {}, "user");
}

export async function getServerCoachSession(sessionId: string) {
  return serverApiFetch<{
    session?: {
      id: string;
      title: string;
      created_at: string;
      updated_at: string;
    };
    messages: Array<{
      id: string;
      session_id: string;
      sender: "user" | "ai";
      message: string;
      needs_consultation: boolean;
      sent_at: string;
    }>;
  }>(`/coach/sessions/${encodeURIComponent(sessionId)}/`, {}, "user");
}

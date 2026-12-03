/**
 * Jimamet API Client
 * All requests go through Next.js API routes (proxy) which handle
 * auth tokens via HttpOnly cookies. The browser never sees raw tokens.
 *
 * Includes in-memory request caching with TTL for frequently-accessed data.
 */

// ═══════════════════════════════════════════════════
//  IN-MEMORY REQUEST CACHE
// ═══════════════════════════════════════════════════

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const _cache = new Map<string, CacheEntry<unknown>>();
let _cacheOwnerKey: string | null = null;
let _cacheGeneration = 0;

// Cross-tab cache invalidation in the browser so switching/logging out in another tab clears stale PII
const _authBroadcast =
  typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("jimamet-auth")
    : null;
if (_authBroadcast) {
  _authBroadcast.onmessage = () => {
    _cache.clear();
    _cacheOwnerKey = null;
    _cacheGeneration += 1;
  };
}

/** TTLs in milliseconds */
const CACHE_TTL = {
  profile: 5 * 60 * 1000,       // 5 min
  dashboard: 30 * 1000,          // 30s
  coachSessions: 15 * 1000,      // 15s
  foodRecords: 60 * 1000,        // 1 min
} as const;

function cacheGet<T>(key: string): T | null {
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    _cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function cacheSet(key: string, data: unknown, ttlMs: number, expectedGeneration: number) {
  if (expectedGeneration !== _cacheGeneration) return;
  _cache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

function syncCacheOwner(ownerKey: string, expectedGeneration: number): number {
  if (!ownerKey || expectedGeneration !== _cacheGeneration) return expectedGeneration;
  if (_cacheOwnerKey !== null && _cacheOwnerKey !== ownerKey) {
    _cache.clear();
    _cacheGeneration += 1;
  }
  _cacheOwnerKey = ownerKey;
  return _cacheGeneration;
}

function cacheInvalidate(...prefixes: string[]) {
  for (const key of _cache.keys()) {
    if (prefixes.some((p) => key.startsWith(p))) {
      _cache.delete(key);
    }
  }
}

/** Clear all client cache (e.g. on logout, account switch, or auth failure) */
export function clearApiCache(broadcast = false) {
  _cache.clear();
  _cacheOwnerKey = null;
  _cacheGeneration += 1;
  if (broadcast) {
    try {
      _authBroadcast?.postMessage("clear");
    } catch {}
  }
}

function extractOwnerIdentity(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  const nestedUser =
    record.user && typeof record.user === "object"
      ? (record.user as Record<string, unknown>)
      : null;
  const candidate =
    record.id ??
    record.user_id ??
    nestedUser?.id ??
    record.username ??
    nestedUser?.username;
  return candidate ? String(candidate) : "";
}

// ── Base Fetch Helper ──
// All requests go through the Next.js proxy with explicit portal role isolation
function getPortalRole(): "ahli_gizi" | "user" {
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/ahli-gizi")) {
    return "ahli_gizi";
  }
  return "user";
}

function getPortalHeaders(): Record<string, string> {
  return { "X-Portal-Role": getPortalRole() };
}

function handleUnauthorizedRedirect(status: number) {
  if (status !== 401) return;
  clearApiCache();
  if (typeof window !== "undefined") {
    const path = window.location.pathname;
    if (path !== "/login" && path !== "/register") {
      window.location.replace(`/login?role=${getPortalRole()}`);
    }
  }
}

async function apiFetch(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...getPortalHeaders(),
    ...(options.headers as Record<string, string>),
  };

  // Strip trailing slash before query/end so Next.js doesn't 308-redirect every proxy call
  const normalizedEndpoint = endpoint.replace(/\/+(?=\?|$)/, "");
  const res = await fetch(`/api/proxy${normalizedEndpoint}`, {
    ...options,
    headers,
  });
  handleUnauthorizedRedirect(res.status);
  return res;
}

// ═══════════════════════════════════════════════════
//  AUTH
// ═══════════════════════════════════════════════════

export async function apiRegister(data: {
  username: string;
  email: string;
  password: string;
  full_name: string;
  age?: number;
  weight?: number;
  height?: number;
  activity_level?: string;
}) {
  const res = await fetch("/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  if (res.ok) {
    clearApiCache(true);
    const uid = extractOwnerIdentity(json);
    if (uid) syncCacheOwner(`user:${uid}`, _cacheGeneration);
  }
  return { ok: res.ok, data: json };
}

export async function apiLogin(data: { username: string; password: string }) {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  if (res.ok) {
    clearApiCache(true);
    const role =
      json?.role === "ahli_gizi" || json?.role === "nutritionist" ? "ahli_gizi" : "user";
    const uid = extractOwnerIdentity(json);
    if (uid) syncCacheOwner(`${role}:${uid}`, _cacheGeneration);
  }
  return { ok: res.ok, data: json };
}

export async function apiLogout() {
  const res = await fetch("/api/auth/logout", {
    method: "POST",
    headers: getPortalHeaders(),
  });
  clearApiCache(true);
  return { ok: res.ok };
}

export async function apiGetMe() {
  const role = getPortalRole();
  const cacheKey = `me:${role}`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cached = cacheGet<{ ok: boolean; status: number; data: any }>(cacheKey);
  if (cached) return cached;

  const gen = _cacheGeneration;
  const res = await fetch("/api/auth/me", {
    headers: getPortalHeaders(),
  });
  const json = await safeJson(res);
  const result = { ok: res.ok, status: res.status, data: json };
  if (res.ok) {
    const uid = extractOwnerIdentity(json);
    const writeGen = uid ? syncCacheOwner(`${role}:${uid}`, gen) : gen;
    cacheSet(cacheKey, result, CACHE_TTL.dashboard, writeGen);
  } else {
    clearApiCache();
  }
  return result;
}

// ═══════════════════════════════════════════════════
//  USER PROFILE (cached 5 min)
// ═══════════════════════════════════════════════════

export async function apiGetProfile() {
  const cacheKey = "profile";
  const cached = cacheGet<{ ok: boolean; data: unknown }>(cacheKey);
  if (cached) return cached;

  const gen = _cacheGeneration;
  const res = await apiFetch("/profile/");
  const json = await safeJson(res);
  const result = { ok: res.ok, data: json };
  if (res.ok) {
    const uid = extractOwnerIdentity(json);
    const writeGen = uid ? syncCacheOwner(`user:${uid}`, gen) : gen;
    cacheSet(cacheKey, result, CACHE_TTL.profile, writeGen);
  }
  return result;
}

export async function apiUpdateProfile(data: Record<string, unknown>) {
  const res = await apiFetch("/profile/update/", {
    method: "PUT",
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  // Invalidate profile + dashboard + auth/me caches on successful mutation
  if (res.ok) cacheInvalidate("profile", "dashboard", "me");
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  FOOD RECORDS (cached 1 min)
// ═══════════════════════════════════════════════════

export async function apiListFoodRecords(params?: {
  limit?: number;
  offset?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.offset !== undefined) qs.set("offset", String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : "";
  const cacheKey = `foodRecords:${query}`;

  if (!query) {
    const cached = cacheGet<{ ok: boolean; data: unknown }>(cacheKey);
    if (cached) return cached;
  }

  const gen = _cacheGeneration;
  const res = await apiFetch(`/food/${query}`);
  const json = await safeJson(res);
  const result = { ok: res.ok, data: json };
  if (res.ok && !query) cacheSet(cacheKey, result, CACHE_TTL.foodRecords, gen);
  return result;
}

export async function apiUpdateFoodRecord(
  id: string,
  data: {
    food_name?: string;
    calories?: number;
    protein?: number;
    carbs?: number;
    fat?: number;
    fiber?: number;
    sugar?: number;
    recorded_at?: string;
  }
) {
  const res = await apiFetch(`/food/${encodeURIComponent(id)}/update/`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  if (res.ok) cacheInvalidate("foodRecords", "dashboard");
  return { ok: res.ok, data: json };
}

export async function apiDeleteFoodRecord(id: string) {
  const res = await apiFetch(`/food/${encodeURIComponent(id)}/delete/`, { method: "DELETE" });
  const json = res.status === 204 ? null : await safeJson(res);
  if (res.ok) cacheInvalidate("foodRecords", "dashboard");
  return { ok: res.ok, data: json };
}

export async function apiCreateFoodRecord(data: {
  food_name: string;
  calories: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  fiber?: number;
  sugar?: number;
  consumed_at?: string;
  image_url?: string;
}) {
  const res = await apiFetch("/food/create/", {
    method: "POST",
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  // Invalidate food + dashboard caches
  cacheInvalidate("foodRecords", "dashboard");
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  DASHBOARD SUMMARY (cached 30s)
// ═══════════════════════════════════════════════════

export async function apiDashboardSummary() {
  const cacheKey = "dashboard:";
  const cached = cacheGet<{ ok: boolean; data: unknown }>(cacheKey);
  if (cached) return cached;

  const gen = _cacheGeneration;
  const res = await apiFetch("/dashboard/summary/");
  const json = await safeJson(res);
  const result = { ok: res.ok, data: json };
  if (res.ok) cacheSet(cacheKey, result, CACHE_TTL.dashboard, gen);
  return result;
}

// ═══════════════════════════════════════════════════
//  CONSULTATIONS (Coach → Nutritionist)
// ═══════════════════════════════════════════════════

export async function apiListConsultations() {
  const res = await apiFetch("/consultations/");
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiCreateConsultation(coach_message: string) {
  const res = await apiFetch("/consultations/create/", {
    method: "POST",
    body: JSON.stringify({ coach_message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiUpdateConsultation(
  id: string,
  data: { status?: string; nutritionist_notes?: string; handled_by?: string }
) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(id)}/update/`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteConsultation(id: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(id)}/delete/`, {
    method: "DELETE",
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiGetPatientDetails(consultationId: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/patient/`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  CONSULTATION CHAT (User <-> Nutritionist)
// ═══════════════════════════════════════════════════

export async function apiListChat(consultationId: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiSendChat(consultationId: string, message: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/send/`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiMarkChatStatus(
  consultationId: string,
  status: "delivered" | "read",
  messageIds?: string[]
) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/status/`, {
    method: "POST",
    body: JSON.stringify(
      messageIds && messageIds.length > 0
        ? { status, message_ids: messageIds }
        : { status }
    ),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiEditChat(chatId: string, message: string) {
  const res = await apiFetch(`/chat/${encodeURIComponent(chatId)}/edit/`, {
    method: "PATCH",
    body: JSON.stringify({ message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteChat(chatId: string) {
  const res = await apiFetch(`/chat/${encodeURIComponent(chatId)}/delete/`, {
    method: "DELETE",
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  NUTRICOACH AI (Coach Sessions - cached 15s)
// ═══════════════════════════════════════════════════

export async function apiListCoachSessions() {
  const cacheKey = "coachSessions:list";
  const cached = cacheGet<{ ok: boolean; data: unknown }>(cacheKey);
  if (cached) return cached;

  const gen = _cacheGeneration;
  const res = await apiFetch("/coach/sessions/");
  const json = await safeJson(res);
  const result = { ok: res.ok, data: json };
  if (res.ok) cacheSet(cacheKey, result, CACHE_TTL.coachSessions, gen);
  return result;
}

export async function apiCreateCoachSession(title?: string) {
  const res = await apiFetch("/coach/sessions/create/", {
    method: "POST",
    body: JSON.stringify(title ? { title } : {}),
  });
  const json = await safeJson(res);
  cacheInvalidate("coachSessions");
  return { ok: res.ok, data: json };
}

export async function apiGetCoachSession(sessionId: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteCoachSession(sessionId: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/delete/`, {
    method: "DELETE",
  });
  const json = await safeJson(res);
  cacheInvalidate("coachSessions");
  return { ok: res.ok, data: json };
}

export async function apiSendCoachMessage(sessionId: string, message: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/chat/`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
  const json = await safeJson(res);
  // Invalidate session list cache since updated_at changes
  cacheInvalidate("coachSessions");
  return { ok: res.ok, data: json };
}

export async function apiRagStatus() {
  const res = await apiFetch("/rag/status/");
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiRagSearch(
  query: string,
  k = 5,
  docType?: "food_nutrition" | "clinical_guideline"
) {
  const params = new URLSearchParams({ q: query, k: String(k) });
  if (docType) params.set("type", docType);
  const res = await apiFetch(`/rag/search/?${params.toString()}`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}


// ═══════════════════════════════════════════════════
//  FOOD DETECTION (Real-time Vision & Video)
// ═══════════════════════════════════════════════════

export async function apiGetWsToken(): Promise<string | null> {
  // Tickets are single-use and short-lived; always fetch a fresh ticket per connection
  try {
    const res = await apiFetch("/auth/ws-token/");
    if (!res.ok) return null;
    const json = await res.json();
    return json?.ws_token || null;
  } catch {
    return null;
  }
}

function buildWsUrl(path: string, wsToken?: string | null): string {
  const query = wsToken ? `?ws_token=${encodeURIComponent(wsToken)}` : "";
  if (process.env.NEXT_PUBLIC_WS_URL) {
    return `${process.env.NEXT_PUBLIC_WS_URL.replace(/\/$/, "")}${path}${query}`;
  }
  if (typeof window !== "undefined") {
    const isHttps = window.location.protocol === "https:";
    const isStandardPort =
      window.location.port === "" ||
      window.location.port === "80" ||
      window.location.port === "443";
    if (isHttps || isStandardPort) {
      return `${isHttps ? "wss" : "ws"}://${window.location.host}${path}${query}`;
    }
    const host = window.location.hostname || "127.0.0.1";
    return `ws://${host}:8000${path}${query}`;
  }
  return `ws://127.0.0.1:8000${path}${query}`;
}

export function getWsConsultationUrl(consultationId: string, wsToken?: string | null): string {
  return buildWsUrl(`/ws/consultation/${encodeURIComponent(consultationId)}/`, wsToken);
}

export function isDetectWsSupported(): boolean {
  if (process.env.NEXT_PUBLIC_WS_URL) return true;
  if (typeof window !== "undefined") {
    if (window.location.protocol === "https:") {
      // Production HTTPS behind Nginx/Caddy proxies /ws/ on port 443;
      // local dev:https on a custom port (e.g. :3000) falls back to /api/proxy/detect-frame.
      return window.location.port === "" || window.location.port === "443";
    }
    return window.location.protocol === "http:";
  }
  return true;
}

export function getWsDetectUrl(wsToken?: string | null): string {
  return buildWsUrl("/ws/detect-stream/", wsToken);
}

async function safeJson(res: Response) {
  try {
    return await res.json();
  } catch {
    const msg = `Respons server tidak valid (HTTP ${res.status}).`;
    return { status: "error", error: msg, message: msg };
  }
}

export async function apiDetectFood(formData: FormData, fast = false) {
  const res = await fetch(`/api/proxy/detect-food?fast=${fast ? "1" : "0"}`, {
    method: "POST",
    headers: getPortalHeaders(),
    body: formData,
  });
  handleUnauthorizedRedirect(res.status);
  const json = await safeJson(res);
  return { ok: res.ok, status: res.status, data: json };
}

export async function apiDetectFrame(payload: {
  frame: string;
  conf?: number;
  imgsz?: number;
  fast?: boolean;
}) {
  const res = await apiFetch("/detect-frame/", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const json = await safeJson(res);
  return { ok: res.ok, status: res.status, data: json };
}

export async function apiDetectVideo(formData: FormData) {
  const res = await fetch("/api/proxy/detect-video", {
    method: "POST",
    headers: getPortalHeaders(),
    body: formData,
  });
  handleUnauthorizedRedirect(res.status);
  const json = await safeJson(res);
  return { ok: res.ok, status: res.status, data: json };
}

// ═══════════════════════════════════════════════════
//  VALIDATED FOOD CATALOG & PATIENT REQUESTS
// ═══════════════════════════════════════════════════

export interface CatalogFoodItem {
  id: string;
  food_name: string;
  calories_100g: number;
  protein_100g: number;
  carbs_100g: number;
  fat_100g: number;
  fiber_100g: number;
  sugar_100g: number;
  serving_grams: number;
  source: "nutritionist" | "dataset";
  validated_by: string;
}

export interface FoodValidationRequest extends CatalogFoodItem {
  status: "pending" | "approved" | "rejected";
  requested_by: string | null;
  requester_name: string;
  request_notes: string;
  rejection_reason: string;
  created_at: string;
  updated_at: string;
}

export async function apiSearchFoodCatalog(query: string, limit = 15) {
  const qs = new URLSearchParams({ q: query, limit: String(limit) });
  const res = await apiFetch(`/food/catalog/search/?${qs.toString()}`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiListFoodRequests(countsOnly = false) {
  const qs = countsOnly ? "?counts_only=1" : "";
  const res = await apiFetch(`/food/requests/${qs}`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiCreateFoodRequest(payload: Record<string, unknown>) {
  const res = await apiFetch("/food/requests/", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiUpdateFoodRequest(id: string, payload: Record<string, unknown>) {
  const res = await apiFetch(`/food/requests/${encodeURIComponent(id)}/`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteFoodRequest(id: string) {
  const res = await apiFetch(`/food/requests/${encodeURIComponent(id)}/`, {
    method: "DELETE",
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

/**
 * Jimamet Mobile API Client (React Native / Expo)
 * 1:1 Parity with Web API client, adapted with SecureStore for token management.
 */

import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import Constants from 'expo-constants';

const TOKEN_KEY = 'jimamet_auth_token';
export const IS_DEV_MODE =
  typeof __DEV__ !== 'undefined' ? __DEV__ : process.env.NODE_ENV !== 'production';

// Production builds MUST set EXPO_PUBLIC_API_URL (https://...) & EXPO_PUBLIC_WS_URL (wss://...)
const envApiUrl = process.env.EXPO_PUBLIC_API_URL?.trim().replace(/\/$/, '');
const envWsUrl = process.env.EXPO_PUBLIC_WS_URL?.trim().replace(/\/$/, '');
const hasProductionHttpsUrl = Boolean(envApiUrl && /^https:\/\//i.test(envApiUrl));
const SAFE_HOST_RE = /^[a-zA-Z0-9.-]+$/;

// Automatically detect host IP from Expo Metro bundler or EXPO_PUBLIC_API_HOST env var (dev only)
const envHost = IS_DEV_MODE ? process.env.EXPO_PUBLIC_API_HOST?.trim() : undefined;
const detectedExpoHost = IS_DEV_MODE
  ? Constants.expoConfig?.hostUri?.split(':')[0] ||
    (Constants as any)?.manifest2?.extra?.expoGo?.debuggerHost?.split(':')[0] ||
    (Constants as any)?.manifest?.debuggerHost?.split(':')[0] ||
    Constants.experienceUrl?.split('://')[1]?.split(':')[0]?.split('/')[0]
  : undefined;

export const HOST_CANDIDATES = IS_DEV_MODE
  ? (Array.from(
      new Set(
        [
          envHost,
          detectedExpoHost,
          '10.0.2.2',
          '127.0.0.1',
        ].filter(Boolean)
      )
    ) as string[])
  : [];

let activeHost = envHost || detectedExpoHost || '127.0.0.1';

// Screen cache reset listeners registered by tab screens so logout clears all in-memory user data
const logoutResetListeners = new Set<() => void>();
export function registerCacheReset(fn: () => void) {
  logoutResetListeners.add(fn);
}
function clearMobileCache() {
  logoutResetListeners.forEach((fn) => {
    try { fn(); } catch {}
  });
}

// Unauthorized (401) listeners registered by root layout to bounce expired/revoked sessions to login
const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(fn: () => void) {
  unauthorizedListeners.add(fn);
  return () => {
    unauthorizedListeners.delete(fn);
  };
}

// Auth state listeners so root layout's Stack.Protected stays in sync with login/register/logout
const authStateListeners = new Set<(authenticated: boolean) => void>();
export function onAuthStateChange(fn: (authenticated: boolean) => void) {
  authStateListeners.add(fn);
  return () => {
    authStateListeners.delete(fn);
  };
}
function notifyAuthState(authenticated: boolean) {
  authStateListeners.forEach((fn) => {
    try { fn(authenticated); } catch {}
  });
}
async function handleUnauthorizedResponse(endpoint: string, res: Response): Promise<Response> {
  if (
    res.status === 401 &&
    !endpoint.startsWith('/auth/login') &&
    !endpoint.startsWith('/auth/register')
  ) {
    await removeAuthToken();
    clearMobileCache();
    unauthorizedListeners.forEach((fn) => {
      try { fn(); } catch {}
    });
  }
  return res;
}

export function getActiveHost() {
  if (envApiUrl) {
    try {
      return new URL(envApiUrl).host;
    } catch {
      return '';
    }
  }
  return Platform.OS === 'web' ? '127.0.0.1' : activeHost;
}

export function setActiveHost(newHost: string) {
  if (!IS_DEV_MODE || !newHost || !newHost.trim()) return;
  const cleaned = newHost
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/:8000.*$/, '')
    .replace(/\/.*$/, '');
  if (cleaned && SAFE_HOST_RE.test(cleaned)) {
    activeHost = cleaned;
  }
}

export function getApiBaseUrl() {
  if (!IS_DEV_MODE) {
    return hasProductionHttpsUrl && envApiUrl ? envApiUrl : '';
  }
  if (envApiUrl) return envApiUrl;
  return `http://${getActiveHost()}:8000/api`;
}

function getWsBaseUrl() {
  if (!IS_DEV_MODE) {
    if (envWsUrl && /^wss:\/\//i.test(envWsUrl)) return envWsUrl;
    if (hasProductionHttpsUrl && envApiUrl) {
      return envApiUrl.replace(/^https:/i, 'wss:').replace(/\/api$/, '');
    }
    return '';
  }
  if (envWsUrl) return envWsUrl;
  if (envApiUrl) {
    return envApiUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/api$/, '');
  }
  return `ws://${getActiveHost()}:8000`;
}

// ═══════════════════════════════════════════════════
//  TOKEN MANAGEMENT
// ═══════════════════════════════════════════════════

let memoryToken: string | null = null;

export async function getAuthToken(): Promise<string | null> {
  if (memoryToken) return memoryToken;
  try {
    const stored = await SecureStore.getItemAsync(TOKEN_KEY);
    if (stored) memoryToken = stored;
    return stored;
  } catch {
    return null;
  }
}

async function setAuthToken(token: string): Promise<void> {
  memoryToken = token;
  try {
    await SecureStore.setItemAsync(TOKEN_KEY, token);
  } catch (e) {
    console.warn('SecureStore setItem failed:', e);
  }
  notifyAuthState(true);
}

async function removeAuthToken(): Promise<void> {
  memoryToken = null;
  try {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
  } catch (e) {
    console.warn('SecureStore deleteItem failed:', e);
  }
  notifyAuthState(false);
}

// ── Base Fetch Helper ──
async function apiFetch(endpoint: string, options: RequestInit = {}): Promise<Response> {
  const token = await getAuthToken();
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: `Token ${token}` } : {}),
    ...(options.headers as Record<string, string>),
  };

  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;

  const isChat = cleanEndpoint.includes('/chat');
  const isDetectFrame = cleanEndpoint.includes('detect-frame');
  const isDetect = cleanEndpoint.includes('detect') && !isDetectFrame;
  const isFoodCreate = cleanEndpoint.includes('/food/create');
  // AI chat & full detection call 9Router; food/create uploads base64 images to storage
  const timeoutMs = isChat ? 45000 : isDetect ? 50000 : isFoodCreate ? 25000 : isDetectFrame ? 8000 : 12000;

  // Production builds never fall back to cleartext HTTP LAN probing (prevents token leaks on public Wi-Fi)
  if (!IS_DEV_MODE) {
    if (!hasProductionHttpsUrl || !envApiUrl) {
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: 'Konfigurasi server produksi (HTTPS) belum diatur.' }),
      } as Response;
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${envApiUrl}${cleanEndpoint}`, {
        ...options,
        headers,
        signal: controller.signal,
      });
      return await handleUnauthorizedResponse(cleanEndpoint, res);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // Direct request without LAN auto-probe when explicit URL is set or running on Expo Web
  const directBase = envApiUrl || (Platform.OS === 'web' ? 'http://127.0.0.1:8000/api' : null);
  if (directBase) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${directBase}${cleanEndpoint}`, {
        ...options,
        headers,
        signal: controller.signal,
      });
      return await handleUnauthorizedResponse(cleanEndpoint, res);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // Try activeHost first with full timeout; fallback probes stay fast (2s) so UI never freezes for 75s
  const hostsToTry = [activeHost, ...HOST_CANDIDATES.filter((h) => h !== activeHost)];
  for (let i = 0; i < hostsToTry.length; i++) {
    const host = hostsToTry[i];
    const attemptTimeout = i === 0 ? timeoutMs : Math.min(timeoutMs, 2000);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), attemptTimeout);
    const targetUrl = `http://${host}:8000/api${cleanEndpoint}`;

    try {
      const res = await fetch(targetUrl, {
        ...options,
        headers,
        signal: controller.signal,
      });
      activeHost = host;
      clearTimeout(timeoutId);
      return await handleUnauthorizedResponse(cleanEndpoint, res);
    } catch {
      clearTimeout(timeoutId);
    }
  }

  return {
    ok: false,
    status: 503,
    json: async () => ({ error: 'Koneksi ke server gagal. Pastikan terhubung ke Wi-Fi / Hotspot PC.' }),
  } as Response;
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
  const res = await apiFetch('/auth/register/', {
    method: 'POST',
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  if (res.ok && json.token) {
    clearMobileCache();
    await setAuthToken(json.token);
  }
  return { ok: res.ok, data: json };
}

export async function apiLogin(data: { username: string; password: string }) {
  const res = await apiFetch('/auth/login/', {
    method: 'POST',
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  if (res.ok && json.token) {
    if (json.role === 'ahli_gizi' || json.role === 'nutritionist') {
      // Revoke issued session immediately without persisting token on mobile
      const base = getApiBaseUrl();
      if (base) {
        fetch(`${base}/auth/logout/`, {
          method: 'POST',
          headers: { Authorization: `Token ${json.token}` },
        }).catch(() => {});
      }
      return {
        ok: false,
        data: { error: 'Akun Ahli Gizi hanya dapat diakses melalui Portal Web Jimamet.' },
      };
    }
    clearMobileCache();
    await setAuthToken(json.token);
  }
  return { ok: res.ok, data: json };
}

export async function apiLogout() {
  try {
    await apiFetch('/auth/logout/', { method: 'POST' });
  } catch {
    // Always clear local session even if device is offline or API times out
  }
  await removeAuthToken();
  clearMobileCache();
  return { ok: true };
}

export async function apiGetMe() {
  const token = await getAuthToken();
  if (!token) return { ok: false, data: null };
  const res = await apiFetch('/auth/me/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  USER PROFILE
// ═══════════════════════════════════════════════════

export async function apiGetProfile() {
  const res = await apiFetch('/profile/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiUpdateProfile(data: Record<string, unknown>) {
  const res = await apiFetch('/profile/update/', {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  DASHBOARD & SUMMARY
// ═══════════════════════════════════════════════════

export async function apiDashboardSummary() {
  const res = await apiFetch('/dashboard/summary/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

async function safeJson(res: Response) {
  try {
    return await res.json();
  } catch {
    return { error: `Respons server tidak valid (HTTP ${res.status}).` };
  }
}

// ═══════════════════════════════════════════════════
//  FOOD RECORDS
// ═══════════════════════════════════════════════════

export async function apiListFoodRecords(params?: {
  limit?: number;
  offset?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiFetch(`/food/${query}`);
  const json = await safeJson(res);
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
  const res = await apiFetch('/food/create/', {
    method: 'POST',
    body: JSON.stringify(data),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteFoodRecord(id: string) {
  const res = await apiFetch(`/food/${encodeURIComponent(id)}/delete/`, { method: 'DELETE' });
  return { ok: res.ok };
}

// ═══════════════════════════════════════════════════
//  NUTRICOACH AI CHAT
// ═══════════════════════════════════════════════════

export async function apiListCoachSessions() {
  const res = await apiFetch('/coach/sessions/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiCreateCoachSession(title?: string) {
  const res = await apiFetch('/coach/sessions/create/', {
    method: 'POST',
    body: JSON.stringify(title ? { title } : {}),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiGetCoachSession(sessionId: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteCoachSession(sessionId: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/delete/`, {
    method: 'DELETE',
  });
  return { ok: res.ok };
}

export async function apiSendCoachMessage(sessionId: string, message: string) {
  const res = await apiFetch(`/coach/sessions/${encodeURIComponent(sessionId)}/chat/`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  FOOD DETECTION (VISION & CAMERA)
// ═══════════════════════════════════════════════════

// expo/fetch's convertFormDataAsync rejects RN's legacy { uri } part unless it provides bytes()
async function readImageBytes(imageUri: string, base64?: string): Promise<Uint8Array> {
  try {
    const fileRes = await fetch(imageUri);
    if (fileRes.ok) {
      const buf = await fileRes.arrayBuffer();
      if (buf.byteLength > 0) return new Uint8Array(buf);
    }
  } catch {
    // Fall back to in-memory base64 when URI scheme isn't readable by expo/fetch (e.g. content://)
  }
  if (base64) {
    const raw = base64.includes(',') ? base64.slice(base64.indexOf(',') + 1) : base64;
    const bin = atob(raw);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  throw new Error('Tidak dapat membaca data gambar dari perangkat.');
}

export async function apiDetectFood(imageUri: string, conf = 0.30, base64?: string) {
  const formData = new FormData();
  if (Platform.OS === 'web') {
    const blob = await (await fetch(imageUri)).blob();
    formData.append('image', blob, 'meal.jpg');
  } else {
    formData.append('image', {
      uri: imageUri,
      name: 'meal.jpg',
      type: 'image/jpeg',
      bytes: () => readImageBytes(imageUri, base64),
    } as unknown as Blob);
  }
  formData.append('conf', String(conf));

  const res = await apiFetch('/detect-food/', {
    method: 'POST',
    body: formData,
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDetectFrame(payload: {
  frame: string;
  conf?: number;
  imgsz?: number;
}) {
  const res = await apiFetch('/detect-frame/', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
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
  source: 'nutritionist' | 'dataset';
  validated_by: string;
}

export interface FoodValidationRequest extends CatalogFoodItem {
  status: 'pending' | 'approved' | 'rejected';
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

export async function apiListFoodRequests() {
  const res = await apiFetch('/food/requests/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiCreateFoodRequest(payload: {
  food_name: string;
  request_notes?: string;
}) {
  const res = await apiFetch('/food/requests/', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteFoodRequest(id: string) {
  const res = await apiFetch(`/food/requests/${encodeURIComponent(id)}/`, {
    method: 'DELETE',
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

// ═══════════════════════════════════════════════════
//  CONSULTATION REAL-TIME
// ═══════════════════════════════════════════════════

export async function apiListConsultations() {
  const res = await apiFetch('/consultations/');
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiCreateConsultation(coach_message: string) {
  const res = await apiFetch('/consultations/create/', {
    method: 'POST',
    body: JSON.stringify({ coach_message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiDeleteConsultation(consultationId: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/delete/`, {
    method: 'DELETE',
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiListChat(consultationId: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/`);
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiSendChat(consultationId: string, message: string) {
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/send/`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

export async function apiMarkChatStatus(
  consultationId: string,
  status: 'delivered' | 'read',
  messageIds?: string[]
) {
  const body: { status: 'delivered' | 'read'; message_ids?: string[] } = { status };
  if (messageIds && messageIds.length > 0) {
    body.message_ids = messageIds;
  }
  const res = await apiFetch(`/consultations/${encodeURIComponent(consultationId)}/chat/status/`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const json = await safeJson(res);
  return { ok: res.ok, data: json };
}

async function apiGetWsToken(): Promise<string | null> {
  try {
    const res = await apiFetch('/auth/ws-token/');
    if (!res.ok) return null;
    const json = await safeJson(res);
    return json?.ws_token || null;
  } catch {
    return null;
  }
}

export async function getWsConsultationUrl(consultationId: string): Promise<string | null> {
  const wsBase = getWsBaseUrl();
  if (!wsBase) return null;
  // Require a valid short-lived ws_token so transient failures never trigger terminal 4401 closes
  const wsToken = await apiGetWsToken();
  if (!wsToken) return null;
  return `${wsBase}/ws/consultation/${encodeURIComponent(consultationId)}/?ws_token=${encodeURIComponent(wsToken)}`;
}

export async function getWsDetectUrl(): Promise<string | null> {
  const wsBase = getWsBaseUrl();
  if (!wsBase) return null;
  const wsToken = await apiGetWsToken();
  if (!wsToken) return null;
  return `${wsBase}/ws/detect-stream/?ws_token=${encodeURIComponent(wsToken)}`;
}


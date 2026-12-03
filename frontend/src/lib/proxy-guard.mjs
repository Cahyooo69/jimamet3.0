/**
 * Shared proxy path allowlist & traversal guard for /api/proxy/[...path].
 */

const ALLOWED_API_PREFIXES = new Set([
  "health",
  "ready",
  "auth",
  "profile",
  "food",
  "dashboard",
  "consultations",
  "chat",
  "coach",
  "detect-food",
  "detect-frame",
  "detect-video",
  "rag",
]);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const PUBLIC_PROXY_PREFIXES = new Set(["health", "ready"]);
const BLOCKED_AUTH_SUBPATHS = new Set(["webhook", "login", "register", "logout", "me"]);
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VALID_PORTAL_ROLES = new Set(["user", "ahli_gizi", "nutritionist"]);
const INVALID_HOST_CHARS_RE = /[@/\\?#,\s]/;

/**
 * @param {string[]} segments
 * @returns {boolean}
 */
export function isAllowedProxyPath(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  if (!ALLOWED_API_PREFIXES.has(segments[0])) return false;
  // Block internal webhooks and auth routes that must go through HttpOnly /api/auth/*
  if (segments[0] === "auth" && BLOCKED_AUTH_SUBPATHS.has(segments[1])) return false;
  return segments.every(
    (seg) =>
      typeof seg === "string" &&
      seg.length > 0 &&
      seg !== "." &&
      seg !== ".." &&
      SAFE_SEGMENT_RE.test(seg)
  );
}

/**
 * @param {string[]} segments
 * @param {string} [method]
 * @returns {boolean}
 */
export function isPublicProxyPath(segments, method = "GET") {
  const normalizedMethod = typeof method === "string" ? method.toUpperCase() : "";
  if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") return false;
  return Array.isArray(segments) && segments.length > 0 && PUBLIC_PROXY_PREFIXES.has(segments[0]);
}

/**
 * @param {string} method
 * @returns {boolean}
 */
export function isSafeHttpMethod(method) {
  return typeof method === "string" && SAFE_HTTP_METHODS.has(method.toUpperCase());
}

/**
 * @param {Request} request
 * @returns {boolean}
 */
export function isJsonContentType(request) {
  const ct = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return ct === "application/json";
}

/**
 * @param {Request} request
 * @returns {boolean}
 */
export function hasValidPortalRoleHeader(request) {
  const role = request.headers.get("x-portal-role")?.trim();
  return typeof role === "string" && VALID_PORTAL_ROLES.has(role);
}

/**
 * Derive the canonical expected origin (scheme + host) from Host + proxy/TLS settings.
 * Never trusts spoofable X-Forwarded-Host.
 *
 * @param {Request} request
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function getExpectedOrigin(request, env = process.env) {
  let parsedReqUrl;
  try {
    parsedReqUrl = new URL(request.url);
  } catch {
    return null;
  }

  const rawHost = request.headers.get("host")?.trim();
  const host = rawHost || parsedReqUrl.host;
  if (!host || INVALID_HOST_CHARS_RE.test(host)) return null;

  let proto = parsedReqUrl.protocol.replace(/:$/, "").toLowerCase();
  const cookieSecure = env.COOKIE_SECURE?.trim().toLowerCase();
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")
    .at(-1)
    ?.trim()
    .toLowerCase();

  if (cookieSecure === "true" || cookieSecure === "1") {
    proto = "https";
  } else if (forwardedProto === "https" || forwardedProto === "http") {
    proto = forwardedProto;
  }

  if (proto !== "http" && proto !== "https") return null;
  try {
    const candidate = new URL(`${proto}://${host}`);
    if (candidate.pathname !== "/" || candidate.username || candidate.password) {
      return null;
    }
    return candidate.origin;
  } catch {
    return null;
  }
}

/**
 * Enforce strict same-origin browser checks (Sec-Fetch-Site + Origin / Referer)
 * against cross-site and same-site cross-origin CSRF.
 *
 * @param {Request} request
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isSameOriginRequest(request, env = process.env) {
  const expectedOrigin = getExpectedOrigin(request, env);
  if (!expectedOrigin) return false;

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return false;
  }

  const parseHttpOrigin = (raw) => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed.origin;
    } catch {
      return null;
    }
  };

  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    return parseHttpOrigin(originHeader) === expectedOrigin;
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    return parseHttpOrigin(refererHeader) === expectedOrigin;
  }

  return secFetchSite === "same-origin";
}

/**
 * @param {string} ip
 * @returns {boolean}
 */
function isValidIPv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

/**
 * @param {string} ip
 * @returns {boolean}
 */
function isValidIPv6(ip) {
  if (!ip || ip.length > 45 || !ip.includes(":")) return false;
  if (!/^[0-9a-fA-F:.]+$/.test(ip) || ip.includes(":::")) return false;
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return false;

  const parseSide = (side, allowIpv4Tail) => {
    if (!side) return 0;
    const groups = side.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      if (!g) return -1;
      if (allowIpv4Tail && i === groups.length - 1 && g.includes(".")) {
        if (!isValidIPv4(g)) return -1;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        count += 1;
      } else {
        return -1;
      }
    }
    return count;
  };

  if (doubleColonParts.length === 1) {
    return parseSide(doubleColonParts[0], true) === 8;
  }
  const left = parseSide(doubleColonParts[0], false);
  const right = parseSide(doubleColonParts[1], true);
  if (left < 0 || right < 0) return false;
  return left + right < 8;
}

/**
 * @param {unknown} ip
 * @returns {boolean}
 */
export function isValidIp(ip) {
  if (typeof ip !== "string") return false;
  const trimmed = ip.trim();
  if (!trimmed) return false;
  return isValidIPv4(trimmed) || isValidIPv6(trimmed);
}

/**
 * Extract the rightmost X-Forwarded-For hop (set by Nginx $proxy_add_x_forwarded_for),
 * validate it strictly as IPv4/IPv6, and only then attach X-Proxy-Secret.
 * Never falls back to client-spoofable CF-Connecting-IP or X-Real-IP headers.
 *
 * @param {{ headers: Pick<Headers, "get">, url: string }} request
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function buildTrustedProxyHeaders(request, env = process.env) {
  /** @type {Record<string, string>} */
  const headers = {};
  const incomingProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")
    .at(-1)
    ?.trim()
    .toLowerCase();
  const cookieSecure = env.COOKIE_SECURE?.trim().toLowerCase();
  if (
    incomingProto === "https" ||
    request.url.startsWith("https://") ||
    cookieSecure === "true" ||
    cookieSecure === "1"
  ) {
    headers["X-Forwarded-Proto"] = "https";
  }
  const rawXff = request.headers.get("x-forwarded-for");
  const candidate = rawXff ? rawXff.split(",").at(-1)?.trim() || "" : "";
  if (!isValidIp(candidate)) {
    return headers;
  }
  headers["X-Forwarded-For"] = candidate;
  const secret = env.TRUSTED_PROXY_SECRET?.trim();
  if (secret) {
    headers["X-Proxy-Secret"] = secret;
  }
  return headers;
}

/**
 * Read and parse a JSON object request body with a strict byte ceiling.
 *
 * @param {Request} request
 * @param {number} [maxBytes]
 * @returns {Promise<{ ok: true, data: Record<string, unknown> } | { ok: false, status: number, error: string }>}
 */
export async function readBoundedJsonObject(request, maxBytes = 8192) {
  const rawLen = request.headers.get("content-length");
  if (rawLen !== null) {
    const trimmedLen = rawLen.trim();
    if (!/^\d+$/.test(trimmedLen)) {
      return { ok: false, status: 400, error: "Header Content-Length tidak valid." };
    }
    if (Number(trimmedLen) > maxBytes) {
      return { ok: false, status: 413, error: "Ukuran permintaan melebihi batas maksimum." };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: "Body JSON tidak boleh kosong." };
  }

  const buf = await readBoundedBody(request.body, maxBytes);
  if (buf === null) {
    return { ok: false, status: 413, error: "Ukuran permintaan melebihi batas maksimum." };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Payload JSON harus berupa objek." };
    }
    return { ok: true, data: /** @type {Record<string, unknown>} */ (parsed) };
  } catch {
    return { ok: false, status: 400, error: "Payload JSON tidak valid." };
  }
}

/**
 * Read a Web ReadableStream into an ArrayBuffer while aborting immediately if maxBytes is exceeded.
 * Returns null when the body exceeds maxBytes so callers can respond with HTTP 413 without OOM.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {number} maxBytes
 * @returns {Promise<ArrayBuffer | null>}
 */
export async function readBoundedBody(stream, maxBytes) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Determine whether auth cookies should carry the Secure attribute.
 * Honors explicit COOKIE_SECURE override, then inspects X-Forwarded-Proto / request URL
 * so HTTP-only VPS IP deployments still accept login cookies while HTTPS stays Secure.
 *
 * @param {{ headers: Pick<Headers, "get">, url: string }} [request]
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function shouldUseSecureCookie(request, env = process.env) {
  const override = env.COOKIE_SECURE?.trim().toLowerCase();
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;

  if (request) {
    const forwardedProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")[0]
      ?.trim()
      .toLowerCase();
    if (forwardedProto) {
      return forwardedProto === "https";
    }
    return request.url.startsWith("https://");
  }

  return env.NODE_ENV === "production";
}

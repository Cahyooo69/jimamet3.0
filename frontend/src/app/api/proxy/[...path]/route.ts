import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  hasValidPortalRoleHeader,
  isAllowedProxyPath,
  isPublicProxyPath,
  isSafeHttpMethod,
  isSameOriginRequest,
  readBoundedBody,
} from "@/lib/proxy-guard.mjs";
import {
  buildProxyClientHeaders,
  clearAuthCookies,
  DJANGO_API,
  readPortalToken,
  resolvePortalRole,
} from "@/app/api/auth/_cookies";

const MAX_MULTIPART_BYTES = 26 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 15 * 1024 * 1024;

/**
 * Catch-all proxy route.
 * Forwards allowlisted requests from /api/proxy/[...path] -> Django /api/[...path]
 * Enforces same-origin CSRF checks on mutations, auth before reading bodies, bounded uploads, and validated client IP.
 */
async function handler(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path } = await params;
    if (!isAllowedProxyPath(path)) {
      return NextResponse.json(
        { error: "Forbidden proxy path." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    if (!isSafeHttpMethod(request.method)) {
      if (!isSameOriginRequest(request) || !hasValidPortalRoleHeader(request)) {
        return NextResponse.json(
          { error: "Permintaan lintas origin ditolak." },
          { status: 403, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    const cookieStore = await cookies();
    const portal = resolvePortalRole(request);
    const token = readPortalToken(cookieStore, portal);

    if (!isPublicProxyPath(path, request.method) && !token) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }

    const djangoPath = path.join("/");
    const url = new URL(request.url);
    const queryString = url.search;
    const targetUrl = `${DJANGO_API}/${djangoPath}/${queryString}`;

    const headers: Record<string, string> = {
      ...buildProxyClientHeaders(request),
    };
    const contentType = request.headers.get("content-type");
    if (contentType) {
      headers["Content-Type"] = contentType;
    }
    if (token) {
      headers["Authorization"] = `Token ${token}`;
    }

    const hasBody = ["POST", "PUT", "PATCH"].includes(request.method) && request.body !== null;
    const timeoutMs =
      path[0] === "detect-video"
        ? 90000
        : path[0] === "detect-food" || (path[0] === "coach" && path[path.length - 1] === "chat")
        ? 60000
        : 30000;
    const isMultipart = contentType?.toLowerCase().includes("multipart/form-data") ?? false;
    const contentLength = request.headers.get("content-length");
    const maxBytes = isMultipart ? MAX_MULTIPART_BYTES : MAX_BUFFERED_BYTES;

    let forwardBody: BodyInit | undefined;
    let useDuplex = false;
    if (hasBody && request.body) {
      let validContentLength: string | null = null;
      if (contentLength !== null) {
        const trimmedLen = contentLength.trim();
        if (!/^\d+$/.test(trimmedLen)) {
          return NextResponse.json(
            { error: "Header Content-Length tidak valid." },
            { status: 400, headers: { "Cache-Control": "no-store" } }
          );
        }
        const declared = Number(trimmedLen);
        if (!Number.isFinite(declared) || declared > maxBytes) {
          return NextResponse.json(
            { error: "Ukuran permintaan melebihi batas maksimum." },
            { status: 413, headers: { "Cache-Control": "no-store" } }
          );
        }
        validContentLength = trimmedLen;
      }

      if (isMultipart && validContentLength !== null) {
        // Stream large multipart uploads with explicit Content-Length so Daphne/ASGI reads full body
        headers["Content-Length"] = validContentLength;
        forwardBody = request.body;
        useDuplex = true;
      } else {
        // Bound buffered body size chunk-by-chunk so chunked/oversized payloads cannot OOM Next.js
        const buf = await readBoundedBody(request.body, maxBytes);
        if (buf === null) {
          return NextResponse.json(
            { error: "Ukuran permintaan melebihi batas maksimum." },
            { status: 413, headers: { "Cache-Control": "no-store" } }
          );
        }
        forwardBody = buf;
        headers["Content-Length"] = String(buf.byteLength);
      }
    }

    const fetchOptions: RequestInit & { duplex?: "half" } = {
      method: request.method,
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      ...(forwardBody !== undefined
        ? { body: forwardBody, ...(useDuplex ? { duplex: "half" as const } : {}) }
        : {}),
    };

    const djangoRes = await fetch(targetUrl, fetchOptions);

    if (djangoRes.status === 401) {
      const response = NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
      clearAuthCookies(response, portal, request);
      return response;
    }

    if (djangoRes.status === 204) {
      return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }

    const rawText = await djangoRes.text();
    if (!rawText) {
      return new NextResponse(null, { status: djangoRes.status, headers: { "Cache-Control": "no-store" } });
    }
    try {
      const data = JSON.parse(rawText);
      return NextResponse.json(data, {
        status: djangoRes.status,
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return NextResponse.json(
        { error: "Upstream response was not JSON." },
        {
          status: djangoRes.status >= 400 ? djangoRes.status : 502,
          headers: { "Cache-Control": "no-store" },
        }
      );
    }
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return NextResponse.json(
      { error: isTimeout ? "Permintaan melebihi batas waktu." : "Tidak dapat terhubung ke server." },
      { status: isTimeout ? 504 : 502, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;

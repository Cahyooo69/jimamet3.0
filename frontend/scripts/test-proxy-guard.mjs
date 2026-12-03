import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildTrustedProxyHeaders,
  getExpectedOrigin,
  hasValidPortalRoleHeader,
  isAllowedProxyPath,
  isJsonContentType,
  isPublicProxyPath,
  isSafeHttpMethod,
  isSameOriginRequest,
  isValidIp,
  readBoundedBody,
  readBoundedJsonObject,
  shouldUseSecureCookie,
} from "../src/lib/proxy-guard.mjs";

test("allows legitimate API routes", () => {
  assert.equal(isAllowedProxyPath(["profile"]), true);
  assert.equal(isAllowedProxyPath(["food", "create"]), true);
  assert.equal(isAllowedProxyPath(["auth", "ws-token"]), true);
  assert.equal(isAllowedProxyPath(["consultations", "00000000-0000-0000-0000-000000000001", "chat"]), true);
  assert.equal(isAllowedProxyPath(["detect-video"]), true);
});

test("blocks traversal, admin, webhook, auth credential routes, and malformed segments", () => {
  assert.equal(isAllowedProxyPath([]), false);
  assert.equal(isAllowedProxyPath(["admin"]), false);
  assert.equal(isAllowedProxyPath(["..", "admin"]), false);
  assert.equal(isAllowedProxyPath(["food", "..", "admin"]), false);
  assert.equal(isAllowedProxyPath(["auth", "webhook", "supabase"]), false);
  assert.equal(isAllowedProxyPath(["auth", "login"]), false);
  assert.equal(isAllowedProxyPath(["auth", "register"]), false);
  assert.equal(isAllowedProxyPath(["auth", "logout"]), false);
  assert.equal(isAllowedProxyPath(["auth", "me"]), false);
  assert.equal(isAllowedProxyPath(["food", "a\\b"]), false);
  assert.equal(isAllowedProxyPath(["food", ""]), false);
});

test("marks only GET/HEAD health and ready as public proxy paths", () => {
  assert.equal(isPublicProxyPath(["health"]), true);
  assert.equal(isPublicProxyPath(["ready"], "HEAD"), true);
  assert.equal(isPublicProxyPath(["health"], "POST"), false);
  assert.equal(isPublicProxyPath(["ready"], "DELETE"), false);
  assert.equal(isPublicProxyPath(["food", "create"]), false);
  assert.equal(isPublicProxyPath(["detect-video"]), false);
  assert.equal(isPublicProxyPath(["auth", "ws-token"]), false);
});

test("readBoundedBody returns exact bytes within cap and aborts oversized streams", async () => {
  const smallStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.enqueue(new Uint8Array([4, 5]));
      controller.close();
    },
  });
  const okBuf = await readBoundedBody(smallStream, 5);
  assert.ok(okBuf instanceof ArrayBuffer);
  assert.deepEqual(Array.from(new Uint8Array(okBuf)), [1, 2, 3, 4, 5]);

  let pulled = 0;
  const largeStream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(4));
      if (pulled >= 10) controller.close();
    },
  });
  const rejected = await readBoundedBody(largeStream, 6);
  assert.equal(rejected, null);
  assert.ok(pulled <= 2, `Expected early abort, pulled ${pulled} chunks`);
});

test("shouldUseSecureCookie honors COOKIE_SECURE override and forwarded protocol", () => {
  const httpReq = new Request("http://127.0.0.1:3000/api/auth/login");
  const httpsReq = new Request("https://jimamet.example.com/api/auth/login");
  const behindHttpsNginx = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: { "x-forwarded-proto": "https, http" },
  });
  const behindHttpNginx = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: { "x-forwarded-proto": "http" },
  });

  assert.equal(shouldUseSecureCookie(httpReq, { NODE_ENV: "production", COOKIE_SECURE: "true" }), true);
  assert.equal(shouldUseSecureCookie(httpsReq, { NODE_ENV: "production", COOKIE_SECURE: "false" }), false);
  assert.equal(shouldUseSecureCookie(behindHttpsNginx, { NODE_ENV: "production" }), true);
  assert.equal(shouldUseSecureCookie(behindHttpNginx, { NODE_ENV: "production" }), false);
  assert.equal(shouldUseSecureCookie(httpsReq, { NODE_ENV: "development" }), true);
  assert.equal(shouldUseSecureCookie(httpReq, { NODE_ENV: "production" }), false);
  assert.equal(shouldUseSecureCookie(undefined, { NODE_ENV: "production" }), true);
  assert.equal(shouldUseSecureCookie(undefined, { NODE_ENV: "development" }), false);
});

test("Web and Mobile food-labels dictionaries remain identical", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webLabels = path.resolve(here, "../src/lib/food-labels.ts");
  const mobileLabels = path.resolve(here, "../../mobile/lib/food-labels.ts");
  if (fs.existsSync(mobileLabels)) {
    assert.equal(
      fs.readFileSync(webLabels, "utf8").replace(/\r\n/g, "\n"),
      fs.readFileSync(mobileLabels, "utf8").replace(/\r\n/g, "\n")
    );
  }
});

test("Kategori E: isSameOriginRequest blocks cross-site, same-site subdomain, scheme downgrade, null, and missing headers", () => {
  const prodEnv = { NODE_ENV: "production", COOKIE_SECURE: "true" };
  const devEnv = { NODE_ENV: "development" };

  // Legitimate HTTPS browser behind Nginx (internal http://127.0.0.1:3000 URL + Host + X-Forwarded-Proto)
  const okProd = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "https",
      origin: "https://jimamet.my.id",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(getExpectedOrigin(okProd, prodEnv), "https://jimamet.my.id");
  assert.equal(isSameOriginRequest(okProd, prodEnv), true);

  // Default port normalization (:443 -> https://jimamet.my.id)
  const okDefaultPort = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: {
      host: "JIMAMET.MY.ID:443",
      "x-forwarded-proto": "https",
      origin: "https://jimamet.my.id",
    },
  });
  assert.equal(isSameOriginRequest(okDefaultPort, prodEnv), true);

  // Local dev HTTP origin
  const okDev = new Request("http://localhost:3000/api/proxy/food/create", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isSameOriginRequest(okDev, devEnv), true);

  // Cross-site form POST (Lead 14)
  const crossSite = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "https",
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    },
  });
  assert.equal(isSameOriginRequest(crossSite, prodEnv), false);

  // Same-site cross-origin sibling subdomain CSRF (Lead 15)
  const sameSiteSubdomain = new Request("http://127.0.0.1:3000/api/proxy/food/create", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "https",
      origin: "https://blog.jimamet.my.id",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isSameOriginRequest(sameSiteSubdomain, prodEnv), false);

  // Scheme downgrade from http://jimamet.my.id to https://jimamet.my.id
  const schemeDowngrade = new Request("http://127.0.0.1:3000/api/auth/logout", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "http",
      origin: "http://jimamet.my.id",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isSameOriginRequest(schemeDowngrade, prodEnv), false);

  // Origin: null (sandboxed iframe / data URL)
  const nullOrigin = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: { host: "jimamet.my.id", "x-forwarded-proto": "https", origin: "null" },
  });
  assert.equal(isSameOriginRequest(nullOrigin, prodEnv), false);

  // Missing Origin, Referer, and Sec-Fetch-Site must fail closed
  const barePost = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: { host: "jimamet.my.id", "x-forwarded-proto": "https" },
  });
  assert.equal(isSameOriginRequest(barePost, prodEnv), false);

  // Spoofed X-Forwarded-Host must be ignored
  const spoofedXfh = new Request("http://127.0.0.1:3000/api/auth/login", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      origin: "https://evil.example",
    },
  });
  assert.equal(isSameOriginRequest(spoofedXfh, prodEnv), false);

  // Malformed Host header with userinfo/path/comma rejected
  for (const badHost of ["evil.com@jimamet.my.id", "jimamet.my.id/evil", "jimamet.my.id, evil.com"]) {
    const req = new Request("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: { host: badHost, "x-forwarded-proto": "https", origin: "https://jimamet.my.id" },
    });
    assert.equal(isSameOriginRequest(req, prodEnv), false);
  }

  // Referer fallback when Origin absent (allowed only for same-origin https/http, rejected otherwise)
  const okReferer = new Request("http://127.0.0.1:3000/api/auth/logout", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "https",
      referer: "https://jimamet.my.id/dashboard",
    },
  });
  assert.equal(isSameOriginRequest(okReferer, prodEnv), true);

  const badReferer = new Request("http://127.0.0.1:3000/api/auth/logout", {
    method: "POST",
    headers: {
      host: "jimamet.my.id",
      "x-forwarded-proto": "https",
      referer: "https://evil.example/https://jimamet.my.id",
    },
  });
  assert.equal(isSameOriginRequest(badReferer, prodEnv), false);
});

test("Kategori E: content-type, method, and portal header helpers enforce strict CSRF prerequisites", () => {
  assert.equal(isSafeHttpMethod("GET"), true);
  assert.equal(isSafeHttpMethod("HEAD"), true);
  assert.equal(isSafeHttpMethod("OPTIONS"), true);
  assert.equal(isSafeHttpMethod("POST"), false);
  assert.equal(isSafeHttpMethod("PATCH"), false);
  assert.equal(isSafeHttpMethod("DELETE"), false);

  assert.equal(
    isJsonContentType(new Request("http://localhost/x", { headers: { "content-type": "application/json; charset=utf-8" } })),
    true
  );
  assert.equal(
    isJsonContentType(new Request("http://localhost/x", { headers: { "content-type": "text/plain" } })),
    false
  );
  assert.equal(
    isJsonContentType(new Request("http://localhost/x", { headers: { "content-type": "application/x-www-form-urlencoded" } })),
    false
  );
  assert.equal(isJsonContentType(new Request("http://localhost/x")), false);

  assert.equal(hasValidPortalRoleHeader(new Request("http://localhost/x", { headers: { "x-portal-role": "user" } })), true);
  assert.equal(
    hasValidPortalRoleHeader(new Request("http://localhost/x", { headers: { "x-portal-role": "ahli_gizi" } })),
    true
  );
  assert.equal(hasValidPortalRoleHeader(new Request("http://localhost/x")), false);
  assert.equal(hasValidPortalRoleHeader(new Request("http://localhost/x", { headers: { "x-portal-role": "admin" } })), false);
});

test("Kategori E: readBoundedJsonObject enforces 8KB ceiling, Content-Length validation, and plain object shape", async () => {
  const okReq = new Request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "21" },
    body: JSON.stringify({ username: "alice" }),
  });
  const ok = await readBoundedJsonObject(okReq, 8192);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.data, { username: "alice" });

  // Declared oversized Content-Length -> 413
  const bigDeclared = new Request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "9999999" },
    body: "{}",
  });
  const resBigDeclared = await readBoundedJsonObject(bigDeclared, 8192);
  assert.equal(resBigDeclared.ok, false);
  if (!resBigDeclared.ok) assert.equal(resBigDeclared.status, 413);

  // Malformed Content-Length -> 400
  const badCl = new Request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "1e3" },
    body: "{}",
  });
  const resBadCl = await readBoundedJsonObject(badCl, 8192);
  assert.equal(resBadCl.ok, false);
  if (!resBadCl.ok) assert.equal(resBadCl.status, 400);

  // Chunked oversized body without Content-Length -> 413
  const bigStreamReq = new Request("http://localhost/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "x".repeat(9000) }),
  });
  const resBigStream = await readBoundedJsonObject(bigStreamReq, 8192);
  assert.equal(resBigStream.ok, false);
  if (!resBigStream.ok) assert.equal(resBigStream.status, 413);

  // Non-object JSON (array) and malformed JSON -> 400
  for (const raw of ["[1,2,3]", '"hello"', "{broken"]) {
    const req = new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    const res = await readBoundedJsonObject(req, 8192);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 400);
  }
});

test("Kategori E: isValidIp and buildTrustedProxyHeaders ignore CF-Connecting-IP/X-Real-IP and validate rightmost XFF", () => {
  for (const good of ["203.0.113.42", "127.0.0.1", "0.0.0.0", "::1", "2001:db8::1", "::ffff:192.168.1.1"]) {
    assert.equal(isValidIp(good), true, `Expected valid IP: ${good}`);
  }
  for (const bad of ["", "unknown", "192.168.01.1", "256.1.1.1", "1.2.3.4:8080", "2001:db8::1::2", ":1", "1:2:3:4:5:6:7::8"]) {
    assert.equal(isValidIp(bad), false, `Expected invalid IP: ${bad}`);
  }

  const env = { TRUSTED_PROXY_SECRET: "shared-secret" };

  // Spoofed CF-Connecting-IP / X-Real-IP without X-Forwarded-For must NOT get stamped with X-Proxy-Secret
  const spoofedFallback = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: { "cf-connecting-ip": "1.2.3.4", "x-real-ip": "5.6.7.8" },
  });
  assert.deepEqual(buildTrustedProxyHeaders(spoofedFallback, env), {});

  // Invalid rightmost XFF must NOT fall back to left-hand IP or attach X-Proxy-Secret
  const badXff = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: { "x-forwarded-for": "1.2.3.4, not-an-ip", "x-real-ip": "5.6.7.8" },
  });
  assert.deepEqual(buildTrustedProxyHeaders(badXff, env), {});

  // Valid rightmost XFF appended by Nginx gets forwarded + stamped with X-Proxy-Secret
  const nginxXff = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
  });
  assert.deepEqual(buildTrustedProxyHeaders(nginxXff, env), {
    "X-Forwarded-For": "203.0.113.42",
    "X-Proxy-Secret": "shared-secret",
  });

  // HTTPS behind Nginx or COOKIE_SECURE=true forwards X-Forwarded-Proto: https so Django SECURE_SSL_REDIRECT never 301-loops
  const httpsNginxXff = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: {
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.42",
    },
  });
  assert.deepEqual(buildTrustedProxyHeaders(httpsNginxXff, { ...env, COOKIE_SECURE: "true" }), {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-For": "203.0.113.42",
    "X-Proxy-Secret": "shared-secret",
  });
  // Even if COOKIE_SECURE=false lingers after IP->HTTPS upgrade, incoming HTTPS X-Forwarded-Proto is preserved
  assert.deepEqual(buildTrustedProxyHeaders(httpsNginxXff, { ...env, COOKIE_SECURE: "false" }), {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-For": "203.0.113.42",
    "X-Proxy-Secret": "shared-secret",
  });

  // Spoofed leftmost X-Forwarded-Proto ("https, http") must NOT promote HTTP backend traffic to https
  const spoofedProtoChain = new Request("http://127.0.0.1:3000/api/auth/login", {
    headers: {
      "x-forwarded-proto": "https, http",
      "x-forwarded-for": "203.0.113.42",
    },
  });
  assert.deepEqual(buildTrustedProxyHeaders(spoofedProtoChain, env), {
    "X-Forwarded-For": "203.0.113.42",
    "X-Proxy-Secret": "shared-secret",
  });

  // Server Components passing Next.js ReadonlyHeaders ({ headers, url: "" }) preserve HTTPS + real IP + proxy secret
  const ssrHeaders = new Headers({
    "x-forwarded-proto": "https",
    "x-forwarded-for": "198.51.100.7",
  });
  assert.deepEqual(buildTrustedProxyHeaders({ headers: ssrHeaders, url: "" }, { ...env, COOKIE_SECURE: "true" }), {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-For": "198.51.100.7",
    "X-Proxy-Secret": "shared-secret",
  });
});

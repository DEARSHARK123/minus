/**
 * Central API guard for all /api/* routes (Stitch Loop P0-2).
 *
 * Threat model: Minus is a local-first app. Any web page the user visits can
 * issue requests to http://localhost:<port>/api/*, and any process on the
 * LAN can reach the API when the server binds 0.0.0.0 (Docker default).
 * This guard is the single enforcement point, used by src/proxy.ts (central
 * Next.js proxy) and, as defense-in-depth, by each route handler.
 *
 * Auth model (two modes):
 * - Default local mode (no MINUS_API_TOKEN): a session is minted only on a
 *   same-origin document navigation (see src/proxy.ts). The session lives in
 *   an HttpOnly, SameSite=Strict cookie scoped to /api. Cross-site pages
 *   cannot read the cookie (HttpOnly), cannot send it (SameSite=Strict) and
 *   cannot mint one. A local non-browser client can forge the navigation
 *   headers — that residual risk is documented and closed by strict mode.
 * - Strict mode (MINUS_API_TOKEN set): no minting. /api requires
 *   `Authorization: Bearer <token>` (compared with timingSafeEqual) or a
 *   session cookie obtained from POST /api/auth/session with that token.
 *   Non-loopback hosts are rejected outright when no token is configured
 *   (fail closed for 0.0.0.0 binds).
 *
 * Every authenticated write additionally needs a CSRF token when the caller
 * authenticates with the ambient session cookie (double-submit: the token is
 * derived from the session token, sent as the `x-minus-csrf` header and
 * stored in a separate SameSite=Strict cookie the client JS can read).
 * Bearer-token callers are exempt from CSRF: a Bearer token is not ambient
 * auth, so a cross-site page cannot make the browser attach it.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { NextResponse } from 'next/server';

export const SESSION_COOKIE = 'minus_session';
export const CSRF_COOKIE = 'minus_csrf';
export const CSRF_HEADER = 'x-minus-csrf';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SESSION_COOKIE_ATTRS =
  `HttpOnly; SameSite=Strict; Path=/api; Max-Age=${SESSION_TTL_MS / 1000}`;
const CSRF_COOKIE_ATTRS =
  `SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;

// ── Secrets ────────────────────────────────────────────────────────────────

let cachedServerToken: string | null = null;
let cachedSessionSecret: string | null = null;

/** Test-only reset for the in-memory secret caches. */
export function _resetSecurityCachesForTests(): void {
  cachedServerToken = null;
  cachedSessionSecret = null;
}

function securityDir(): string {
  return process.env.MINUS_DATA_DIR
    ? process.env.MINUS_DATA_DIR
    : path.join(os.homedir(), '.minus', 'data');
}

function loadOrCreateSecretFile(name: string, bytes = 32): string {
  const file = path.join(securityDir(), name);
  try {
    const existing = fs.readFileSync(file, 'utf-8').trim();
    if (existing.length >= 32) return existing;
  } catch {
    // fall through to creation
  }
  const value = crypto.randomBytes(bytes).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value + '\n', { mode: 0o600, encoding: 'utf-8' });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Windows ignores chmod; best effort.
    }
    console.warn(
      `[security] Generated new server secret (${name}). ` +
        `It is stored 0600 at ${file}.`,
    );
  } catch {
    // Ephemeral fallback: usable for this process only.
    console.warn(`[security] Could not persist ${name}; using an ephemeral secret.`);
  }
  return value;
}

/** The API token: MINUS_API_TOKEN, else a generated token persisted 0600. */
export function getServerApiToken(): string {
  const env = process.env.MINUS_API_TOKEN?.trim();
  if (env) return env;
  if (!cachedServerToken) {
    cachedServerToken = loadOrCreateSecretFile('api-token');
  }
  return cachedServerToken;
}

/** True when the operator configured an explicit token (strict mode). */
export function isStrictMode(): boolean {
  return !!process.env.MINUS_API_TOKEN?.trim();
}

function getSessionSecret(): string {
  const env = process.env.MINUS_SESSION_SECRET?.trim();
  if (env) return env;
  if (!cachedSessionSecret) {
    cachedSessionSecret = loadOrCreateSecretFile('session-secret');
  }
  return cachedSessionSecret;
}

// ── Timing-safe comparison ─────────────────────────────────────────────────

export function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // Still run a comparison to avoid leaking length via timing.
    const dummy = Buffer.alloc(Math.max(ab.length, bb.length));
    crypto.timingSafeEqual(dummy, dummy);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

// ── Session + CSRF tokens ──────────────────────────────────────────────────

function hmac(secret: string, data: string): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/** Create a session token: v1.<expiryMs>.<random>.<hmac>. */
export function createSessionToken(now: number = Date.now()): string {
  const exp = now + SESSION_TTL_MS;
  const rand = crypto.randomBytes(16).toString('hex');
  const sig = hmac(getSessionSecret(), `session:${exp}:${rand}`);
  return `v1.${exp}.${rand}.${sig}`;
}

export function verifySessionToken(token: string | null | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const [, expRaw, rand, sig] = parts as [string, string, string, string];
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const expected = hmac(getSessionSecret(), `session:${exp}:${rand}`);
  return timingSafeEqualString(sig, expected);
}

/** CSRF token bound to the session token (double-submit). */
export function deriveCsrfToken(sessionToken: string): string {
  return hmac(getSessionSecret(), `csrf:${sessionToken}`);
}

export function verifyCsrfToken(
  sessionToken: string | null | undefined,
  csrfToken: string | null | undefined,
): boolean {
  if (!sessionToken || !csrfToken) return false;
  if (!verifySessionToken(sessionToken)) return false;
  return timingSafeEqualString(csrfToken, deriveCsrfToken(sessionToken));
}

export function sessionCookieHeader(sessionToken: string): string {
  return `${SESSION_COOKIE}=${sessionToken}; ${SESSION_COOKIE_ATTRS}`;
}

export function csrfCookieHeader(csrfToken: string): string {
  return `${CSRF_COOKIE}=${csrfToken}; ${CSRF_COOKIE_ATTRS}`;
}

export function clearCookieHeader(name: string, attrs: string): string {
  return `${name}=; Max-Age=0; ${attrs}`;
}

// ── Request checks ─────────────────────────────────────────────────────────

export interface GuardCheckInput {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
  cookies?: { get(name: string): string | undefined };
}

export interface GuardFailure {
  status: 400 | 401 | 403 | 415 | 503;
  error: string;
}

function isLoopbackHost(host: string): boolean {
  const h = host.split(':')[0]?.toLowerCase() ?? '';
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function getCookieValue(
  input: GuardCheckInput,
  name: string,
): string | undefined {
  if (input.cookies) return input.cookies.get(name);
  const raw = input.headers.get('cookie');
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

/**
 * Run every guard check. Returns null when the request may proceed, or a
 * failure to answer with. Auth is checked before Origin/CSRF so that an
 * unauthenticated cross-site request gets 401 (Loop acceptance) rather
 * than leaking which other checks would fire.
 */
export function checkApiRequest(input: GuardCheckInput): GuardFailure | null {
  let host: string;
  try {
    host = new URL(input.url).host;
  } catch {
    return { status: 400, error: 'Invalid request URL' };
  }
  const method = input.method.toUpperCase();

  // Fail closed for non-loopback binds without an operator token.
  if (!isLoopbackHost(host) && !isStrictMode()) {
    return {
      status: 503,
      error:
        'API is not available on non-localhost hosts without MINUS_API_TOKEN. ' +
        'Set MINUS_API_TOKEN to enable remote access.',
    };
  }

  const authHeader = input.headers.get('authorization') ?? '';
  const bearer = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length)
    : null;
  const bearerValid =
    bearer !== null && timingSafeEqualString(bearer, getServerApiToken());

  const sessionToken = getCookieValue(input, SESSION_COOKIE);
  const sessionValid = verifySessionToken(sessionToken);

  if (!bearerValid && !sessionValid) {
    return { status: 401, error: 'Unauthorized: valid Bearer token or session required' };
  }

  // Cross-site browser requests must never ride the ambient session cookie.
  const secFetchSite = input.headers.get('sec-fetch-site')?.toLowerCase();
  if (secFetchSite === 'cross-site' && !bearerValid) {
    return { status: 403, error: 'Forbidden: cross-site requests are rejected' };
  }

  // Origin must match Host for cookie-authenticated requests, unless the
  // caller presents a valid CSRF token (same-origin API clients only).
  const origin = input.headers.get('origin');
  if (origin && !bearerValid) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return { status: 403, error: 'Forbidden: malformed Origin header' };
    }
    if (originHost !== host) {
      const csrf = input.headers.get(CSRF_HEADER);
      if (!verifyCsrfToken(sessionToken, csrf)) {
        return { status: 403, error: 'Forbidden: Origin does not match Host' };
      }
    }
  }

  // State-changing methods with a body must be JSON (blocks simple-request
  // CSRF). Bodiless writes (e.g. DELETE by id in the query string) carry no
  // attacker-controlled payload, so they are not subject to this check.
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const length = Number(input.headers.get('content-length') ?? '0');
    const chunked = (input.headers.get('transfer-encoding') ?? '').includes('chunked');
    if (length > 0 || chunked) {
      const contentType = (input.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
      if (contentType !== 'application/json') {
        return {
          status: 415,
          error: 'Unsupported Media Type: state-changing API calls require application/json',
        };
      }
    }
    // Cookie-authenticated writes need the double-submit CSRF token.
    if (!bearerValid) {
      const csrf = input.headers.get(CSRF_HEADER);
      if (!verifyCsrfToken(sessionToken, csrf)) {
        return { status: 403, error: 'Forbidden: missing or invalid CSRF token' };
      }
    }
  }

  return null;
}

/**
 * NextRequest adapter: returns a NextResponse to answer with, or null to
 * proceed. Generic so callers with a typed NextResponse<T> return type
 * (e.g. the learning route's NextResponse<ApiResponse>) can return it
 * directly without a cast.
 */
export function guardApiRequest<T = unknown>(request: {
  method: string;
  url: string;
  headers: { get(name: string): string | null };
  cookies: { get(name: string): { value: string } | undefined };
}): NextResponse<T> | null {
  const failure = checkApiRequest({
    method: request.method,
    url: request.url,
    headers: request.headers,
    cookies: {
      get: (name: string) => request.cookies.get(name)?.value,
    },
  });
  if (!failure) return null;
  return NextResponse.json(
    { success: false, error: failure.error },
    { status: failure.status },
  ) as NextResponse<T>;
}

/** Mint a fresh session (used by the proxy on same-origin navigation only). */
export function mintSession(): { sessionToken: string; csrfToken: string } {
  const sessionToken = createSessionToken();
  return { sessionToken, csrfToken: deriveCsrfToken(sessionToken) };
}

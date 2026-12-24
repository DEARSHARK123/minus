import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  checkApiRequest,
  createSessionToken,
  deriveCsrfToken,
  verifySessionToken,
  mintSession,
  SESSION_TTL_MS,
  _resetSecurityCachesForTests,
  type GuardCheckInput,
} from '../api-guard';

const TOKEN = 'test-token-1234567890';
const SESSION_SECRET = 'test-session-secret-1234567890';

function makeInput(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
}): GuardCheckInput {
  const headers = Object.fromEntries(
    Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const cookies = opts.cookies ?? {};
  return {
    method: opts.method ?? 'GET',
    url: opts.url ?? 'http://localhost:3000/api/agent',
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    cookies: {
      get: (name: string) => cookies[name],
    },
  };
}

function bearerInput(extra: Record<string, string> = {}): GuardCheckInput {
  return makeInput({
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'content-length': '2',
      ...extra,
    },
  });
}

describe('api-guard (Stitch Loop P0-2)', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minus-api-guard-'));
    process.env.MINUS_DATA_DIR = tmpRoot;
    process.env.MINUS_API_TOKEN = TOKEN;
    process.env.MINUS_SESSION_SECRET = SESSION_SECRET;
    _resetSecurityCachesForTests();
  });

  afterEach(() => {
    delete process.env.MINUS_DATA_DIR;
    delete process.env.MINUS_API_TOKEN;
    delete process.env.MINUS_SESSION_SECRET;
    _resetSecurityCachesForTests();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('unauthenticated request -> 401', () => {
    const failure = checkApiRequest(makeInput({}));
    expect(failure?.status).toBe(401);
  });

  it('wrong Bearer token -> 401', () => {
    const failure = checkApiRequest(
      makeInput({ headers: { authorization: 'Bearer wrong-token' } }),
    );
    expect(failure?.status).toBe(401);
  });

  it('valid Bearer token passes a JSON POST', () => {
    expect(checkApiRequest(bearerInput())).toBeNull();
  });

  it('valid Bearer token with a non-JSON body -> 415', () => {
    const failure = checkApiRequest(
      bearerInput({ 'content-type': 'text/plain' }),
    );
    expect(failure?.status).toBe(415);
  });

  it('valid session cookie passes a GET', () => {
    const { sessionToken } = mintSession();
    expect(verifySessionToken(sessionToken)).toBe(true);
    const failure = checkApiRequest(
      makeInput({ cookies: { minus_session: sessionToken } }),
    );
    expect(failure).toBeNull();
  });

  it('session cookie without CSRF token cannot write -> 403', () => {
    const { sessionToken } = mintSession();
    const failure = checkApiRequest(
      makeInput({
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '2' },
        cookies: { minus_session: sessionToken },
      }),
    );
    expect(failure?.status).toBe(403);
  });

  it('session cookie with valid CSRF token can write', () => {
    const { sessionToken, csrfToken } = mintSession();
    const failure = checkApiRequest(
      makeInput({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          'x-minus-csrf': csrfToken,
        },
        cookies: { minus_session: sessionToken },
      }),
    );
    expect(failure).toBeNull();
  });

  it('cross-site Sec-Fetch-Site with session cookie -> 403', () => {
    const { sessionToken } = mintSession();
    const failure = checkApiRequest(
      makeInput({
        headers: { 'sec-fetch-site': 'cross-site' },
        cookies: { minus_session: sessionToken },
      }),
    );
    expect(failure?.status).toBe(403);
  });

  it('cross-site Origin with session cookie and no CSRF -> 403', () => {
    const { sessionToken } = mintSession();
    const failure = checkApiRequest(
      makeInput({
        headers: { origin: 'https://evil.example' },
        cookies: { minus_session: sessionToken },
      }),
    );
    expect(failure?.status).toBe(403);
  });

  it('expired session token -> 401', () => {
    const expired = createSessionToken(Date.now() - SESSION_TTL_MS - 1000);
    expect(verifySessionToken(expired)).toBe(false);
    const failure = checkApiRequest(
      makeInput({ cookies: { minus_session: expired } }),
    );
    expect(failure?.status).toBe(401);
  });

  it('tampered CSRF token -> 403 on write', () => {
    const { sessionToken } = mintSession();
    const failure = checkApiRequest(
      makeInput({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          'x-minus-csrf': 'tampered',
        },
        cookies: { minus_session: sessionToken },
      }),
    );
    expect(failure?.status).toBe(403);
  });

  it('non-loopback host without an operator token -> 503 (fail closed)', () => {
    delete process.env.MINUS_API_TOKEN;
    _resetSecurityCachesForTests();
    const failure = checkApiRequest(
      makeInput({ url: 'http://192.168.1.10:3000/api/settings/data' }),
    );
    expect(failure?.status).toBe(503);
  });

  it('CSRF token is bound to its session token', () => {
    const a = mintSession();
    const b = mintSession();
    expect(deriveCsrfToken(a.sessionToken)).not.toBe(
      deriveCsrfToken(b.sessionToken),
    );
  });
});

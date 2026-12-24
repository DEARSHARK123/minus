/**
 * Client-side API fetch wrapper (Stitch Loop P0-2).
 *
 * Every /api call goes through here so it carries the double-submit CSRF
 * token (read from the `minus_csrf` cookie set by the server) alongside the
 * HttpOnly SameSite=Strict session cookie the browser attaches itself.
 * Bearer-token callers (scripts, tests) bypass CSRF — the wrapper only adds
 * the header when a CSRF cookie exists.
 *
 * On 401 the wrapper dispatches a `minus:unauthorized` window event; the
 * AuthGate component listens for it and shows the token login dialog
 * (strict mode only — in default local mode the proxy mints a session on
 * page load, so the UI normally never sees a 401).
 */

export function getCsrfToken(): string | null {
  if (typeof document === 'undefined') return null;
  for (const part of document.cookie.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'minus_csrf') return decodeURIComponent(rest.join('='));
  }
  return null;
}

export async function apiFetch(
  input: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  const csrf = getCsrfToken();
  if (csrf && !headers.has('x-minus-csrf')) {
    headers.set('x-minus-csrf', csrf);
  }
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('minus:unauthorized'));
  }
  return response;
}

/** Log in with the server API token (strict mode). */
export async function loginWithToken(token: string): Promise<boolean> {
  const res = await fetch('/api/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  return res.ok;
}

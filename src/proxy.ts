/**
 * Central API guard (Stitch Loop P0-2, Option A).
 *
 * Next.js 16 proxy: runs before every /api/* route and before page
 * navigations. /api/* requests must pass the shared guard in
 * src/lib/security/api-guard.ts (auth + Origin + Sec-Fetch-Site +
 * Content-Type + CSRF). /api/auth/session is the login endpoint and is
 * exempt so a user can obtain a session.
 *
 * Session minting: in default local mode (no MINUS_API_TOKEN) a session
 * cookie is minted only on a same-origin document navigation — i.e. the
 * local user opening the app in their own browser. Cross-site requests
 * never mint a session, and the cookie is HttpOnly + SameSite=Strict so a
 * cross-site page can neither read nor send it. In strict mode
 * (MINUS_API_TOKEN set) there is no minting: the operator's token is
 * required via POST /api/auth/session.
 */

import { NextResponse, type NextRequest } from 'next/server';
import {
  checkApiRequest,
  isStrictMode,
  mintSession,
  verifySessionToken,
  sessionCookieHeader,
  csrfCookieHeader,
  SESSION_COOKIE,
} from '@/lib/security/api-guard';

export const config = {
  matcher: [
    '/api/:path*',
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};

export function proxy(request: NextRequest): NextResponse {
  const pathname = request.nextUrl.pathname;

  // Login / session-status endpoint: exempt from the guard.
  if (pathname === '/api/auth/session') {
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/')) {
    const failure = checkApiRequest({
      method: request.method,
      url: request.url,
      headers: request.headers,
    });
    if (failure) {
      return NextResponse.json(
        { success: false, error: failure.error },
        { status: failure.status },
      );
    }
    return NextResponse.next();
  }

  // Page navigation: mint a session only for the local user opening the app
  // in their own browser (same-origin navigation, loopback host, non-strict).
  const response = NextResponse.next();
  if (isStrictMode()) return response;
  const dest = request.headers.get('sec-fetch-dest');
  const site = request.headers.get('sec-fetch-site');
  const host = request.nextUrl.host;
  const loopback =
    host.startsWith('localhost:') ||
    host.startsWith('127.0.0.1:') ||
    host === 'localhost' ||
    host === '127.0.0.1';
  const existing = request.cookies.get(SESSION_COOKIE)?.value;
  if (
    loopback &&
    dest === 'document' &&
    (site === 'same-origin' || site === 'none' || site === null) &&
    !verifySessionToken(existing)
  ) {
    const { sessionToken, csrfToken } = mintSession();
    response.headers.append('Set-Cookie', sessionCookieHeader(sessionToken));
    response.headers.append('Set-Cookie', csrfCookieHeader(csrfToken));
  }
  return response;
}

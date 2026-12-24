import { NextRequest, NextResponse } from 'next/server';
import {
  getServerApiToken,
  isStrictMode,
  timingSafeEqualString,
  verifySessionToken,
  mintSession,
  sessionCookieHeader,
  csrfCookieHeader,
  clearCookieHeader,
  SESSION_COOKIE,
  CSRF_COOKIE,
} from '@/lib/security/api-guard';

export const runtime = 'nodejs';

const SESSION_ATTRS =
  'HttpOnly; SameSite=Strict; Path=/api; Max-Age=604800';
const CSRF_ATTRS = 'SameSite=Strict; Path=/; Max-Age=604800';

/** Session status for the client login gate. */
export async function GET(request: NextRequest): Promise<Response> {
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  return NextResponse.json({
    success: true,
    data: {
      authenticated: verifySessionToken(token),
      strict: isStrictMode(),
    },
  });
}

/**
 * Log in with the server API token (MINUS_API_TOKEN, or the generated
 * token persisted at ~/.minus/data/api-token). Sets the HttpOnly
 * SameSite=Strict session cookie plus the double-submit CSRF cookie.
 */
export async function POST(request: NextRequest): Promise<Response> {
  let body: { token?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON' }, { status: 400 });
  }
  const supplied = typeof body.token === 'string' ? body.token : '';
  if (!supplied || !timingSafeEqualString(supplied, getServerApiToken())) {
    return NextResponse.json(
      { success: false, error: 'Invalid API token' },
      { status: 401 },
    );
  }
  const { sessionToken, csrfToken } = mintSession();
  const res = NextResponse.json({ success: true, data: { authenticated: true } });
  res.headers.append('Set-Cookie', sessionCookieHeader(sessionToken));
  res.headers.append('Set-Cookie', csrfCookieHeader(csrfToken));
  return res;
}

/** Log out: clear both cookies. */
export async function DELETE(): Promise<Response> {
  const res = NextResponse.json({ success: true, data: { authenticated: false } });
  res.headers.append('Set-Cookie', clearCookieHeader(SESSION_COOKIE, SESSION_ATTRS));
  res.headers.append('Set-Cookie', clearCookieHeader(CSRF_COOKIE, CSRF_ATTRS));
  return res;
}

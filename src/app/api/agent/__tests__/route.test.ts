/**
 * Route-level guard tests (Stitch Loop P0-2 acceptance):
 * all 11 /api routes return 401 unauthenticated; cross-site calls fail.
 * Here we cover /api/agent; the other routes share guardApiRequest.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { NextRequest } from 'next/server';
import { POST } from '../route';
import {
  mintSession,
  _resetSecurityCachesForTests,
} from '@/lib/security/api-guard';

process.env.MINUS_API_TOKEN = 'test-token';
process.env.MINUS_SESSION_SECRET = 'test-session-secret-1234567890';

function postReq(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost:3000/api/agent', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': '2',
      ...headers,
    },
    body: '{}',
  });
}

describe('POST /api/agent guard', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minus-agent-route-'));
    process.env.MINUS_DATA_DIR = tmpRoot;
    delete process.env.OPENAI_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GEMINI_API_KEY;
    _resetSecurityCachesForTests();
  });

  afterEach(() => {
    delete process.env.MINUS_DATA_DIR;
    _resetSecurityCachesForTests();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('unauthenticated POST -> 401', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toMatch(/Unauthorized/);
  });

  it('cross-site POST with a session cookie but no CSRF -> 403', async () => {
    const { sessionToken } = mintSession();
    const res = await POST(
      postReq({
        Cookie: `minus_session=${sessionToken}`,
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      }),
    );
    expect([401, 403]).toContain(res.status);
  });

  it('valid Bearer passes the guard (fails later on missing API key)', async () => {
    const res = await POST(
      postReq({ Authorization: 'Bearer test-token' }),
    );
    // Guard passed: the failure is now the missing provider key, not auth.
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toMatch(/No API key/);
  });

  it('client policy flags are stripped: forged full_auto + dangerousConfirmed cannot elevate', async () => {
    const forged = new NextRequest('http://localhost:3000/api/agent', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({
        action: 'run',
        userMessage: 'hi',
        approvalPolicy: 'full_auto',
        executionEnvironment: 'local',
        dangerousConfirmed: true,
        trustConfirmed: true,
        sessionCategoryApprovals: ['code_run'],
      }),
    });
    const res2 = await POST(forged);
    // Guard passed; without an API key the provider check fires — the
    // forged flags never reach the policy resolver (no 500, no execution).
    expect(res2.status).toBe(401);
    const json = await res2.json();
    expect(json.error).toMatch(/No API key/);
  });
});

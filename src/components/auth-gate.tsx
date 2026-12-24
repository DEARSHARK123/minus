'use client';

/**
 * Minimal login gate for strict mode (MINUS_API_TOKEN set).
 *
 * In default local mode the proxy mints a session on page load, so this
 * dialog never appears. When the server runs in strict mode (e.g. Docker
 * bound to 0.0.0.0), /api calls return 401 until the user enters the API
 * token once; the token is exchanged for an HttpOnly SameSite=Strict
 * session cookie and is never stored in the browser.
 */

import { useCallback, useEffect, useState } from 'react';
import { loginWithToken } from '@/lib/client/api-fetch';

export function AuthGate() {
  const [open, setOpen] = useState(false);
  const [strict, setStrict] = useState(false);
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onUnauthorized = () => {
      void fetch('/api/auth/session')
        .then((r) => r.json())
        .then((j) => {
          if (j?.data?.strict) {
            setStrict(true);
            setOpen(true);
          }
        })
        .catch(() => undefined);
    };
    window.addEventListener('minus:unauthorized', onUnauthorized);
    return () => window.removeEventListener('minus:unauthorized', onUnauthorized);
  }, []);

  const submit = useCallback(async () => {
    if (!token.trim()) return;
    setBusy(true);
    setError('');
    try {
      const ok = await loginWithToken(token.trim());
      if (!ok) {
        setError('令牌无效，请检查 MINUS_API_TOKEN。');
        return;
      }
      setOpen(false);
      setToken('');
      window.location.reload();
    } finally {
      setBusy(false);
    }
  }, [token]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="登录 Minus"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 100,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0,0,0,0.5)',
      }}
    >
      <div
        style={{
          background: 'var(--surface, #fff)',
          color: 'var(--text, #000)',
          borderRadius: 12,
          padding: 24,
          width: 'min(92vw, 420px)',
        }}
      >
        <h2 style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>需要登录</h2>
        <p style={{ fontSize: 13, marginBottom: 12 }}>
          服务器运行在严格模式（已配置 MINUS_API_TOKEN）。请输入 API 令牌以继续；
          {strict ? '令牌仅用于换取会话 Cookie，不会保存在浏览器中。' : ''}
        </p>
        <input
          type="password"
          value={token}
          autoComplete="off"
          placeholder="MINUS_API_TOKEN"
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
          }}
          style={{
            width: '100%',
            border: '1px solid #ccc',
            borderRadius: 8,
            padding: '10px 12px',
            fontSize: 14,
            marginBottom: 8,
          }}
        />
        {error && <p style={{ color: '#b91c1c', fontSize: 12 }}>{error}</p>}
        <button
          type="button"
          disabled={busy || !token.trim()}
          onClick={() => void submit()}
          style={{
            width: '100%',
            borderRadius: 8,
            padding: '10px 12px',
            fontSize: 14,
            fontWeight: 700,
            cursor: busy ? 'wait' : 'pointer',
          }}
        >
          {busy ? '验证中…' : '登录'}
        </button>
      </div>
    </div>
  );
}

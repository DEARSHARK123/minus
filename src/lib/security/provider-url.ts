/**
 * Provider baseUrl validation (Stitch Loop P0-adjacent SSRF finding).
 *
 * An unvalidated baseUrl lets any API caller redirect outbound LLM requests
 * to an internal host and capture the server API key. Enforcement:
 *  - https only;
 *  - hostname must be on the allowlist for that provider (or the operator
 *    allowlist MINUS_ALLOWED_PROVIDER_HOSTS);
 *  - literal IP hosts are rejected outright;
 *  - at save time, the hostname is DNS-resolved and every resolved address
 *    must be public (rejects DNS rebinding to loopback / private / metadata
 *    addresses, incl. 169.254.169.254).
 *
 * The sync check runs on every resolve (no DNS — cheap, no network); the
 * async check runs at save time in writeProviderSecret.
 */

import dns from 'node:dns';
import net from 'node:net';

export const DEFAULT_PROVIDER_HOSTS: Record<string, string[]> = {
  openai: ['api.openai.com'],
  anthropic: ['api.anthropic.com'],
  deepseek: ['api.deepseek.com'],
  gemini: ['generativelanguage.googleapis.com'],
};

function operatorAllowedHosts(): string[] {
  const raw = process.env.MINUS_ALLOWED_PROVIDER_HOSTS ?? '';
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function allowedHostsFor(providerId: string): string[] {
  const base = DEFAULT_PROVIDER_HOSTS[providerId] ?? [];
  return [...new Set([...base, ...operatorAllowedHosts()])];
}

export function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10) return true; // 10/8
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a === 127) return true; // 127/8 loopback
    if (a === 169 && b === 254) return true; // 169.254/16 link-local (incl. cloud metadata)
    if (a === 0) return true; // 0.0.0.0/8
    return false;
  }
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique-local
    return false;
  }
  return false;
}

export interface BaseUrlCheck {
  ok: boolean;
  error?: string;
  hostname?: string;
}

/** Sync checks only: scheme, hostname shape, allowlist, literal IPs. */
export function validateProviderBaseUrlSync(
  rawUrl: string,
  providerId: string,
): BaseUrlCheck {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Invalid provider baseUrl: not a URL` };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Provider baseUrl must use https' };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local')) {
    return { ok: false, error: `Provider baseUrl host "${hostname}" is not allowed` };
  }
  if (net.isIP(hostname) !== 0) {
    return { ok: false, error: 'Provider baseUrl must be a hostname, not a literal IP' };
  }
  if (!allowedHostsFor(providerId).includes(hostname)) {
    return {
      ok: false,
      error:
        `Provider baseUrl host "${hostname}" is not on the allowlist for "${providerId}". ` +
        `Allowed: ${allowedHostsFor(providerId).join(', ') || '(none)'}. ` +
        `An operator may add hosts via MINUS_ALLOWED_PROVIDER_HOSTS.`,
    };
  }
  return { ok: true, hostname };
}

export type DnsLookup = (
  hostname: string,
) => Promise<Array<{ address: string }>>;

const defaultLookup: DnsLookup = async (hostname) => {
  const addrs = await dns.promises.lookup(hostname, { all: true });
  return addrs.map((a) => ({ address: a.address }));
};

/**
 * Full validation: sync checks + DNS resolution. Every resolved address
 * must be public; a failed lookup fails closed.
 */
export async function validateProviderBaseUrl(
  rawUrl: string,
  providerId: string,
  lookup: DnsLookup = defaultLookup,
): Promise<BaseUrlCheck> {
  const sync = validateProviderBaseUrlSync(rawUrl, providerId);
  if (!sync.ok || !sync.hostname) return sync;
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(sync.hostname);
  } catch {
    return { ok: false, error: `Provider baseUrl host "${sync.hostname}" does not resolve` };
  }
  if (resolved.length === 0) {
    return { ok: false, error: `Provider baseUrl host "${sync.hostname}" does not resolve` };
  }
  for (const { address } of resolved) {
    if (isPrivateIp(address)) {
      return {
        ok: false,
        error: `Provider baseUrl host "${sync.hostname}" resolves to non-public address ${address}`,
      };
    }
  }
  return { ok: true, hostname: sync.hostname };
}

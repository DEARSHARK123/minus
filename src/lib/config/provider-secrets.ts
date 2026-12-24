import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { validateProviderBaseUrl } from '@/lib/security/provider-url';

export interface ProviderSecretEntry {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export type ProviderSecretsFile = {
  updatedAt?: string;
  providers: Record<string, ProviderSecretEntry>;
};

function dataDir(): string {
  if (process.env.MINUS_DATA_DIR) {
    return process.env.MINUS_DATA_DIR;
  }
  return path.join(os.homedir(), '.minus', 'data');
}

function secretsPath(): string {
  return path.join(dataDir(), 'provider-secrets.json');
}

async function ensureDir(): Promise<void> {
  const dir = path.dirname(secretsPath());
  await fs.mkdir(dir, { recursive: true });
}

export async function readProviderSecrets(): Promise<ProviderSecretsFile> {
  try {
    const raw = await fs.readFile(secretsPath(), 'utf8');
    const parsed = JSON.parse(raw) as ProviderSecretsFile;
    if (!parsed || typeof parsed !== 'object' || !parsed.providers) {
      return { providers: {} };
    }
    return parsed;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { providers: {} };
    throw err;
  }
}

export async function writeProviderSecret(
  providerId: string,
  entry: ProviderSecretEntry,
): Promise<void> {
  await ensureDir();
  const current = await readProviderSecrets();
  const prev = current.providers[providerId] || {};
  const next: ProviderSecretEntry = { ...prev };

  // SSRF guard (Stitch Loop P1): a new baseUrl is validated (https, host
  // allowlist, DNS must resolve to public addresses) before anything is
  // saved. Invalid input throws and nothing is persisted.
  let baseUrlChanged = false;
  if (entry.baseUrl !== undefined) {
    const trimmed = entry.baseUrl.trim();
    if (trimmed.length > 0) {
      const check = await validateProviderBaseUrl(trimmed, providerId);
      if (!check.ok) {
        throw new Error(check.error ?? 'Invalid provider baseUrl');
      }
      baseUrlChanged = trimmed !== (prev.baseUrl ?? '').trim();
      next.baseUrl = trimmed;
    } else {
      baseUrlChanged = !!(prev.baseUrl ?? '').trim();
      delete next.baseUrl;
    }
  }

  if (typeof entry.apiKey === 'string') {
    const trimmed = entry.apiKey.trim();
    // Empty string from client means "keep existing key" — unless the
    // baseUrl changed, in which case the old key must NOT carry over to
    // the new host (key/baseUrl decoupling).
    if (trimmed.length > 0) {
      next.apiKey = trimmed;
    } else if (baseUrlChanged) {
      delete next.apiKey;
    }
  } else if (baseUrlChanged) {
    // baseUrl changed without a new key: drop the stored key so it is
    // never sent to the new host. The user must re-enter it.
    delete next.apiKey;
  }
  if (entry.model !== undefined) next.model = entry.model.trim();

  current.providers[providerId] = next;
  current.updatedAt = new Date().toISOString();

  const file = secretsPath();
  await fs.writeFile(file, JSON.stringify(current, null, 2), 'utf8');
  try {
    await fs.chmod(file, 0o600);
  } catch {
    // Windows may ignore chmod; best-effort
  }
}

export async function getFileSecret(
  providerId: string,
): Promise<ProviderSecretEntry | undefined> {
  const file = await readProviderSecrets();
  return file.providers[providerId];
}

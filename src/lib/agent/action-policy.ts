/**
 * Server-authoritative execution & safety policy.
 * Policy is derived ONLY from the server-side safety store (written by the
 * authenticated settings UI) and, optionally, a server-held per-chat
 * ceiling. Client-supplied policy fields are never accepted here — the
 * /api/agent route strips and logs them before calling resolveEffectivePolicy.
 *
 * Pure types/helpers live in action-policy-core.ts (client-safe).
 * This module owns Node fs grant/audit persistence and resolveEffectivePolicy.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  compactAuditFile,
  redactAuditDetail,
} from '@/lib/trust/audit-policy';

export type {
  ExecutionEnvironment,
  NetworkAccessMode,
  ApprovalPolicy,
  AutonomyCategory,
  RedLineOp,
  AutonomyGrant,
  EffectivePolicy,
  SafetyAuditKind,
  SafetyAuditEntry,
} from './action-policy-core';

export {
  ALL_AUTONOMY_CATEGORIES,
  RED_LINE_OPS,
  RED_LINE_LABELS,
  CATEGORY_LABELS,
  POLICY_LABELS,
  POLICY_RANK,
  tightenPolicy,
  isApprovalPolicy,
  isExecutionEnvironment,
  isAutonomyCategory,
  normalizeCategories,
  normalizeGrant,
  isGrantExpired,
  isGrantActive,
  categoryForTool,
  detectRedLines,
  isCategoryApproved,
  mayAutoApproveTool,
  migrateFromExecutionMode,
  syncExecutionMode,
  clientDowngradeIfExpired,
} from './action-policy-core';

import type {
  ApprovalPolicy,
  ExecutionEnvironment,
  AutonomyCategory,
  AutonomyGrant,
  EffectivePolicy,
  SafetyAuditEntry,
} from './action-policy-core';
import {
  isApprovalPolicy,
  isGrantActive,
  isGrantExpired,
  normalizeGrant,
  tightenPolicy,
  RED_LINE_OPS,
} from './action-policy-core';
import { readUserConfigurationSync } from '@/lib/config/user-configuration';

// ── Paths ──────────────────────────────────────────────────────────────────

function dataDir(): string {
  if (process.env.MINUS_DATA_DIR) {
    return process.env.MINUS_DATA_DIR;
  }
  return path.join(os.homedir(), '.minus', 'data');
}

function logsDir(): string {
  if (process.env.MINUS_DATA_DIR) {
    return path.join(process.env.MINUS_DATA_DIR, 'logs');
  }
  return path.join(os.homedir(), '.minus', 'logs');
}

export function autonomyGrantPath(): string {
  return path.join(dataDir(), 'autonomy-grant.json');
}

export function safetyAuditPath(): string {
  return path.join(logsDir(), 'safety-audit.jsonl');
}

// ── Grant store (server-side authority) ────────────────────────────────────

interface StoredGrantFile {
  grant: AutonomyGrant | null;
  approvalPolicy: ApprovalPolicy;
  executionEnvironment: ExecutionEnvironment;
  updatedAt: string;
}

function emptyStore(): StoredGrantFile {
  return {
    grant: null,
    approvalPolicy: 'supervised',
    executionEnvironment: 'sandbox',
    updatedAt: new Date().toISOString(),
  };
}

export function readServerSafetyStore(): StoredGrantFile {
  try {
    const p = autonomyGrantPath();
    if (!fs.existsSync(p)) return emptyStore();
    const raw = fs.readFileSync(p, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<StoredGrantFile>;
    return {
      grant: normalizeGrant(parsed.grant ?? null),
      approvalPolicy: isApprovalPolicy(parsed.approvalPolicy)
        ? parsed.approvalPolicy
        : 'supervised',
      executionEnvironment:
        parsed.executionEnvironment === 'local' ? 'local' : 'sandbox',
      updatedAt: typeof parsed.updatedAt === 'string'
        ? parsed.updatedAt
        : new Date().toISOString(),
    };
  } catch {
    return emptyStore();
  }
}

export function writeServerSafetyStore(input: {
  grant: AutonomyGrant | null;
  approvalPolicy: ApprovalPolicy;
  executionEnvironment: ExecutionEnvironment;
}): StoredGrantFile {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const file: StoredGrantFile = {
    grant: normalizeGrant(input.grant),
    approvalPolicy: input.approvalPolicy,
    executionEnvironment: input.executionEnvironment,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(autonomyGrantPath(), JSON.stringify(file, null, 2), 'utf-8');
  writeSafetyAudit({
    kind: input.grant ? 'grant_save' : 'grant_revoke',
    detail: input.grant
      ? `保存授权：${input.approvalPolicy}，类别 ${input.grant.allowedCategories.join(',') || '无'}，至 ${input.grant.expiresAt}`
      : `撤销授权；策略 → ${input.approvalPolicy}`,
    approvalPolicy: input.approvalPolicy,
    executionEnvironment: input.executionEnvironment,
    categories: input.grant?.allowedCategories,
  });
  return file;
}

export function revokeServerGrant(): StoredGrantFile {
  return writeServerSafetyStore({
    grant: null,
    approvalPolicy: 'supervised',
    executionEnvironment: 'sandbox',
  });
}

// ── Audit ──────────────────────────────────────────────────────────────────

export function writeSafetyAudit(
  entry: Omit<SafetyAuditEntry, 'timestamp'> & { timestamp?: string },
): void {
  try {
    const dir = logsDir();
    fs.mkdirSync(dir, { recursive: true });
    compactAuditFile(safetyAuditPath());
    const full: SafetyAuditEntry = {
      timestamp: entry.timestamp || new Date().toISOString(),
      kind: entry.kind,
      detail: redactAuditDetail(entry.detail),
      approvalPolicy: entry.approvalPolicy,
      executionEnvironment: entry.executionEnvironment,
      categories: entry.categories,
    };
    fs.appendFileSync(safetyAuditPath(), JSON.stringify(full) + '\n', 'utf-8');
    compactAuditFile(safetyAuditPath());
  } catch {
    // non-blocking
  }
}

export function readSafetyAuditEntries(limit = 50): SafetyAuditEntry[] {
  try {
    const p = safetyAuditPath();
    if (!fs.existsSync(p)) return [];
    const content = fs.readFileSync(p, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line) as SafetyAuditEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is SafetyAuditEntry => e !== null)
      .reverse();
  } catch {
    return [];
  }
}

// ── Resolve effective policy ───────────────────────────────────────────────

export interface ResolveEffectivePolicyOptions {
  now?: Date;
  serverStore?: StoredGrantFile;
  /**
   * Server-held per-chat ceiling (from the chat-session store). The effective
   * policy is the MORE restrictive of the server policy and this ceiling —
   * monotone tightening only. Never supplied by the client.
   */
  chatCeiling?: ApprovalPolicy;
}

/**
 * Resolve server-effective policy. Inputs are server-side only:
 * the persisted safety store (written by the authenticated settings UI)
 * plus an optional server-held per-chat ceiling.
 *
 * There is intentionally no client-claim parameter anymore (Stitch Loop
 * P0-1): approvalPolicy / executionEnvironment / autonomyGrant /
 * trustConfirmed / dangerousConfirmed / sessionCategoryApprovals sent by a
 * client are stripped by the route and never reach this function.
 *
 * dangerousConfirmed is true only while a valid server grant auto-approves
 * categories (bounded_auto / full_auto). In supervised mode it is always
 * false here; a dangerous tool runs only after a server-side HITL approval
 * (resumeToken pause), which the loop applies per-call.
 */
export function resolveEffectivePolicy(
  opts: ResolveEffectivePolicyOptions = {},
): EffectivePolicy {
  const now = opts.now ?? new Date();
  const store = opts.serverStore ?? readServerSafetyStore();
  const redLines = [...RED_LINE_OPS];

  let approvalPolicy: ApprovalPolicy = store.approvalPolicy;
  let executionEnvironment: ExecutionEnvironment = store.executionEnvironment;
  let grant = isGrantActive(store.grant, now) ? store.grant : null;
  let downgradeReason: string | undefined;

  // Expired server grant → force downgrade (in-memory only; the caller
  // persists the downgrade through the settings store when appropriate).
  if (store.grant && isGrantExpired(store.grant, now)) {
    if (
      store.approvalPolicy === 'bounded_auto' ||
      store.approvalPolicy === 'full_auto'
    ) {
      approvalPolicy = 'supervised';
      executionEnvironment = 'sandbox';
      grant = null;
      downgradeReason = '授权已过期，已降级为监督模式';
      writeSafetyAudit({
        kind: 'grant_expire',
        detail: downgradeReason,
        approvalPolicy: 'supervised',
        executionEnvironment: 'sandbox',
      });
    }
  }

  // Elevated policy without an active grant is impossible from the store
  // alone, but guard anyway: never auto-approve without a live grant.
  if (
    (approvalPolicy === 'bounded_auto' || approvalPolicy === 'full_auto') &&
    !isGrantActive(grant, now)
  ) {
    approvalPolicy = 'supervised';
    executionEnvironment = 'sandbox';
    grant = null;
    if (!downgradeReason) {
      downgradeReason = '自主授权无效，已降级为监督模式';
    }
  }

  // Monotone tightening: a per-chat ceiling may only restrict further.
  if (opts.chatCeiling) {
    const tightened = tightenPolicy(approvalPolicy, opts.chatCeiling);
    if (tightened !== approvalPolicy) {
      approvalPolicy = tightened;
      if (approvalPolicy === 'chat_only') {
        executionEnvironment = 'sandbox';
        grant = null;
      } else if (approvalPolicy === 'supervised') {
        grant = null;
        executionEnvironment = 'sandbox';
      }
      downgradeReason = `本会话安全上限为 ${approvalPolicy}，已收紧`;
    }
  }

  const toolsAllowed = approvalPolicy !== 'chat_only';

  let autoApprovedCategories: AutonomyCategory[] = [];
  if (
    (approvalPolicy === 'bounded_auto' || approvalPolicy === 'full_auto') &&
    isGrantActive(grant, now)
  ) {
    autoApprovedCategories = [...(grant!.allowedCategories)];
  }

  // Server-derived only: true while a live grant auto-approves categories.
  const dangerousConfirmed =
    autoApprovedCategories.length > 0 &&
    (approvalPolicy === 'bounded_auto' || approvalPolicy === 'full_auto');

  const executionMode: 'sandbox' | 'trust' =
    executionEnvironment === 'local' ? 'trust' : 'sandbox';

  return {
    approvalPolicy,
    executionEnvironment,
    executionMode,
    toolsAllowed,
    autoApprovedCategories,
    dangerousConfirmed,
    grant,
    downgradeReason,
    redLines,
    networkAccess: readUserConfigurationSync().networkAccess,
  };
}

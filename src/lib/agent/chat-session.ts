/**
 * Server-side per-chat session state (Stitch Loop P0-1).
 *
 * Category approvals granted through HITL ("approve this category for this
 * session") used to live only in the browser: the client sent
 * sessionCategoryApprovals with every /api/agent call and the server trusted
 * them. Now the server persists them per chatId on disk, and the agent route
 * loads them — the client can no longer grant itself categories.
 *
 * Also holds an optional per-chat policy ceiling (monotone tightening only:
 * a chat may be restricted below the server policy, never raised above it).
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import type { ApprovalPolicy, AutonomyCategory } from './action-policy-core';
import { isApprovalPolicy, isAutonomyCategory } from './action-policy-core';

export interface ChatSession {
  chatId: string;
  approvedCategories: AutonomyCategory[];
  policyCeiling?: ApprovalPolicy;
  updatedAt: string;
}

function dataDir(): string {
  return process.env.MINUS_DATA_DIR
    ? process.env.MINUS_DATA_DIR
    : path.join(os.homedir(), '.minus', 'data');
}

function sessionsDir(): string {
  return path.join(dataDir(), 'chat-sessions');
}

function safeChatId(chatId: string): string {
  const safe = chatId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return safe || 'default';
}

function sessionPath(chatId: string): string {
  return path.join(sessionsDir(), `${safeChatId(chatId)}.json`);
}

export function readChatSession(chatId: string): ChatSession {
  const empty: ChatSession = {
    chatId: safeChatId(chatId),
    approvedCategories: [],
    updatedAt: new Date().toISOString(),
  };
  try {
    const raw = fs.readFileSync(sessionPath(chatId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ChatSession>;
    const cats = Array.isArray(parsed.approvedCategories)
      ? parsed.approvedCategories.filter(isAutonomyCategory)
      : [];
    return {
      chatId: safeChatId(chatId),
      approvedCategories: [...new Set(cats)],
      policyCeiling: isApprovalPolicy(parsed.policyCeiling)
        ? parsed.policyCeiling
        : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : empty.updatedAt,
    };
  } catch {
    return empty;
  }
}

function writeChatSession(session: ChatSession): void {
  fs.mkdirSync(sessionsDir(), { recursive: true });
  const file: ChatSession = { ...session, updatedAt: new Date().toISOString() };
  fs.writeFileSync(sessionPath(session.chatId), JSON.stringify(file, null, 2), 'utf-8');
}

/** Record a server-approved category for this chat (HITL approve_category). */
export function addChatCategoryApproval(
  chatId: string,
  category: AutonomyCategory,
): ChatSession {
  const session = readChatSession(chatId);
  if (!session.approvedCategories.includes(category)) {
    session.approvedCategories.push(category);
  }
  writeChatSession(session);
  return session;
}

/** Set a per-chat policy ceiling. Only tightening is stored (never above the server policy — enforced again at resolve time). */
export function setChatPolicyCeiling(
  chatId: string,
  ceiling: ApprovalPolicy,
): ChatSession {
  const session = readChatSession(chatId);
  session.policyCeiling = ceiling;
  writeChatSession(session);
  return session;
}

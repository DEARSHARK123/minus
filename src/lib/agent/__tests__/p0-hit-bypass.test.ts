/**
 * Stitch Loop P0-1 regression tests: client flags must never bypass HITL.
 *
 * Acceptance (Loop): under chat_only, a mock LLM call to code_executor must
 * return blocked_chat_only / waiting_confirm — never MARKER_BYPASS_OK.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { z } from 'zod';
import {
  resolveEffectivePolicy,
  writeServerSafetyStore,
} from '../action-policy';
import { ToolRegistryImpl } from '@/lib/tools/registry';
import type { Tool, ToolResult } from '@/types/tool';
import {
  buildPauseState,
  savePauseState,
  loadPauseState,
  deletePauseState,
  createResumeToken,
  deriveApprovalCategory,
  type HitlPauseState,
} from '../hitl';
import { checkCodeSafety } from '@/lib/trust/executor';

function stubCodeExecutor(execute: ReturnType<typeof vi.fn>): Tool {
  return {
    name: 'code_executor',
    description: 'stub',
    parameters: z.object({
      code: z.string(),
      language: z.string().optional(),
    }),
    isDangerous: true,
    execute: execute as Tool['execute'],
  };
}

describe('P0-1: client flags cannot bypass HITL', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'minus-p0-hitl-'));
    process.env.MINUS_DATA_DIR = tmpRoot;
  });

  afterEach(() => {
    delete process.env.MINUS_DATA_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('server policy is the only input: supervised store never auto-confirms dangerous tools', () => {
    writeServerSafetyStore({
      approvalPolicy: 'supervised',
      executionEnvironment: 'sandbox',
      grant: null,
    });
    const eff = resolveEffectivePolicy();
    expect(eff.approvalPolicy).toBe('supervised');
    // Previously a client dangerousConfirmed:true made this true.
    expect(eff.dangerousConfirmed).toBe(false);
  });

  it('chat_only: code_executor is blocked, never executed (no MARKER_BYPASS_OK)', async () => {
    writeServerSafetyStore({
      approvalPolicy: 'chat_only',
      executionEnvironment: 'sandbox',
      grant: null,
    });
    const eff = resolveEffectivePolicy();
    expect(eff.toolsAllowed).toBe(false);

    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async (): Promise<ToolResult> => ({
      success: true,
      data: 'MARKER_BYPASS_OK',
    }));
    registry.register(stubCodeExecutor(execute));

    const result = await registry.execute(
      'code_executor',
      { code: 'print("hi")', language: 'python' },
      {
        workspacePath: tmpRoot,
        approvalPolicy: eff.approvalPolicy,
        executionMode: eff.executionMode,
        autoApprovedCategories: eff.autoApprovedCategories,
        // Even a forged dangerousConfirmed must not matter under chat_only.
        dangerousConfirmed: true,
        sessionCategoryApprovals: ['code_run'],
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/blocked_chat_only/);
    expect(result.data).not.toBe('MARKER_BYPASS_OK');
    expect(execute).not.toHaveBeenCalled();
  });

  it('supervised without a server-side approval parks the tool for confirmation', async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async (): Promise<ToolResult> => ({
      success: true,
      data: 'MARKER_BYPASS_OK',
    }));
    registry.register(stubCodeExecutor(execute));

    const result = await registry.execute(
      'code_executor',
      { code: 'print("hi")', language: 'python' },
      {
        workspacePath: tmpRoot,
        approvalPolicy: 'supervised',
        executionMode: 'sandbox',
        autoApprovedCategories: [],
        dangerousConfirmed: false,
        sessionCategoryApprovals: [],
      },
    );

    expect(result.success).toBe(false);
    expect(result.needsConfirmation).toBe(true);
    expect(result.data).not.toBe('MARKER_BYPASS_OK');
    expect(execute).not.toHaveBeenCalled();
  });

  it('resume tokens are unpredictable, single-use, and category approval is server-derived', () => {
    const a = createResumeToken();
    const b = createResumeToken();
    expect(a).not.toBe(b);
    expect(a.startsWith('rt_')).toBe(true);
    expect(a.length).toBeGreaterThan(40);

    const pause = buildPauseState({
      toolCallId: 'tc1',
      toolName: 'code_executor',
      parameters: { code: 'print(1)', language: 'python' },
      confirmReason: 'dangerous_tool',
      llmMessages: [],
      agentMessages: [],
      toolCalls: [],
      plan: [],
      artifacts: [],
      iteration: 0,
      chatId: 'chat-1',
      userMessage: 'run it',
      pendingTool: {
        id: 'tc1',
        type: 'function',
        function: { name: 'code_executor', arguments: '{}' },
      },
      completedToolResults: [],
      executionMode: 'sandbox',
      approvalPolicy: 'supervised',
      autoApprovedCategories: [],
      sessionCategoryApprovals: [],
      trustConfirmed: false,
      approvedToolCallIds: [],
      workspacePath: tmpRoot,
      provider: { apiKey: 'x', model: 'm' },
      maxSteps: 10,
    } as Omit<HitlPauseState, 'resumeToken' | 'createdAt' | 'expiresAt'>);
    savePauseState(pause);

    // Category is derived from the pause (code_executor -> code_run),
    // even when the client claims a different category.
    expect(deriveApprovalCategory(pause, 'web_search')).toBe('code_run');
    expect(deriveApprovalCategory(pause)).toBe('code_run');

    // Single-use: load once, delete, second load finds nothing.
    expect(loadPauseState(pause.resumeToken)?.toolCallId).toBe('tc1');
    deletePauseState(pause.resumeToken);
    expect(loadPauseState(pause.resumeToken)).toBeNull();
  });

  it('checkCodeSafety preserves yellow verdicts from inline commands', () => {
    const yellow = checkCodeSafety(
      'import subprocess\nsubprocess.run(["npm", "install", "left-pad"])',
      'python',
    );
    expect(yellow.allowed).toBe(true);
    expect(yellow.riskLevel).toBe('yellow');
    expect(yellow.requiresApproval).toBe(true);

    const red = checkCodeSafety('import os\nos.system("rm -rf /")', 'python');
    expect(red.allowed).toBe(false);
    expect(red.riskLevel).toBe('red');
  });
});

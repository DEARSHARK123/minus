import { describe, it, expect } from 'vitest';
import {
  extractCommandsFromCode,
  sanitizeCommand,
  DYNAMIC_COMMAND_PREFIX,
} from '../command-sanitizer';
import { checkCodeSafety } from '../executor';

describe('extractCommandsFromCode (Stitch Loop P1: array args)', () => {
  it('extracts python subprocess array args', () => {
    const cmds = extractCommandsFromCode(
      'subprocess.run(["rm", "-rf", "/tmp/x"])',
      'python',
    );
    expect(cmds).toContain('rm -rf /tmp/x');
  });

  it('marks python variable/concat args as dynamic (never silently green)', () => {
    const cmds = extractCommandsFromCode('subprocess.run(cmd)', 'python');
    expect(cmds.some((c) => c.startsWith(DYNAMIC_COMMAND_PREFIX))).toBe(true);
    const fstring = extractCommandsFromCode(
      'os.system(f"rm -rf {target}")',
      'python',
    );
    expect(fstring.some((c) => c.startsWith(DYNAMIC_COMMAND_PREFIX))).toBe(true);
  });

  it('extracts JS spawn array args', () => {
    const cmds = extractCommandsFromCode(
      "spawn('ls', ['-la', '/tmp'])",
      'javascript',
    );
    expect(cmds).toContain('ls -la /tmp');
  });

  it('extracts JS template-literal commands', () => {
    const cmds = extractCommandsFromCode('exec(`rm -rf ${dir}`)', 'javascript');
    expect(cmds.some((c) => c.includes('rm -rf'))).toBe(true);
  });

  it('marks JS variable args as dynamic', () => {
    const cmds = extractCommandsFromCode('exec(userInput)', 'javascript');
    expect(cmds.some((c) => c.startsWith(DYNAMIC_COMMAND_PREFIX))).toBe(true);
  });
});

describe('sanitizeCommand dynamic marker', () => {
  it('dynamic commands are yellow, never green', () => {
    const r = sanitizeCommand(`${DYNAMIC_COMMAND_PREFIX}subprocess`);
    expect(r.allowed).toBe(true);
    expect(r.riskLevel).toBe('yellow');
    expect(r.requiresApproval).toBe(true);
  });
});

describe('checkCodeSafety worst-verdict', () => {
  it('yellow inline commands are preserved (not dropped to green)', () => {
    const r = checkCodeSafety('import os\nos.system("npm install foo")', 'python');
    expect(r.riskLevel).toBe('yellow');
    expect(r.requiresApproval).toBe(true);
  });

  it('array-arg rm is at least yellow', () => {
    const r = checkCodeSafety(
      'import subprocess\nsubprocess.run(["rm", "-rf", "mydir"])',
      'python',
    );
    expect(['yellow', 'red']).toContain(r.riskLevel);
    expect(r.requiresApproval).toBe(true);
  });

  it('plain code stays green', () => {
    const r = checkCodeSafety('print("hello")', 'python');
    expect(r.riskLevel).toBe('green');
    expect(r.requiresApproval).toBe(false);
  });
});

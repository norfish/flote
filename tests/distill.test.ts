import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store.js';
import { alreadyDistilled, buildDistillPrompt, runDistill } from '../src/distill.js';

let tmpRoot: string;
let homeDir: string;
let projectDir: string;
let origCwd: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-distill-'));
  homeDir = path.join(tmpRoot, 'home');
  projectDir = path.join(tmpRoot, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.FLOTE_HOME = homeDir;
  origCwd = process.cwd();
  process.chdir(projectDir);
});

afterEach(() => {
  process.chdir(origCwd);
  delete process.env.FLOTE_HOME;
  process.exitCode = undefined;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let out = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return out;
}

describe('buildDistillPrompt', () => {
  it('包含现有记忆列表和分步指引', () => {
    const m = store.addMemory('project', '构建用 tsc');
    const text = buildDistillPrompt(store.listAllMemories());
    expect(text.startsWith('<flote-distill>')).toBe(true);
    expect(text.endsWith('</flote-distill>')).toBe(true);
    expect(text).toContain('## 现有记忆（用于去重）');
    expect(text).toContain(`${m.id}: 构建用 tsc`);
    expect(text).toContain('用户偏好/习惯');
    expect(text).toContain('flote edit <id>');
    expect(text).toContain('flote add');
    expect(text).toContain('子代理');
  });

  it('没有记忆时注明暂无', () => {
    expect(buildDistillPrompt([])).toContain('（暂无记忆）');
  });
});

describe('runDistill 普通模式', () => {
  it('输出沉淀指引', async () => {
    store.addMemory('project', '一些记忆');
    const out = await captureStdout(() => runDistill({}));
    expect(out).toContain('<flote-distill>');
    expect(out).toContain('一些记忆');
  });
});

describe('runDistill hook 模式', () => {
  it('claude：首次输出 block JSON 并打 marker，之后放行', async () => {
    const first = await captureStdout(() =>
      runDistill({ agent: 'claude', stdinData: '{"session_id":"s1"}' }),
    );
    const parsed = JSON.parse(first.trim()) as { decision: string; reason: string };
    expect(parsed.decision).toBe('block');
    expect(parsed.reason).toContain('flote distill');
    expect(alreadyDistilled('s1')).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.state', 'distilled', 's1'))).toBe(true);

    const second = await captureStdout(() =>
      runDistill({ agent: 'claude', stdinData: '{"session_id":"s1"}' }),
    );
    expect(second).toBe('');

    // 不同 session 仍会阻断
    const other = await captureStdout(() =>
      runDistill({ agent: 'claude', stdinData: '{"session_id":"s2"}' }),
    );
    expect(JSON.parse(other.trim())).toMatchObject({ decision: 'block' });
  });

  it('kimi：首次 stderr + exit code 2，之后放行', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runDistill({ agent: 'kimi', stdinData: '{"session_id":"s1"}' });
      expect(process.exitCode).toBe(2);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('flote distill'));

      process.exitCode = undefined;
      errSpy.mockClear();
      await runDistill({ agent: 'kimi', stdinData: '{"session_id":"s1"}' });
      expect(process.exitCode).toBeUndefined();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('读不到 session_id 时 fail-open 直接放行', async () => {
    const out = await captureStdout(() => runDistill({ agent: 'claude', stdinData: 'not json' }));
    expect(out).toBe('');
    expect(process.exitCode).toBeUndefined();
  });
});

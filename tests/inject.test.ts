import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store.js';
import {
  alreadyInjected,
  buildInjectContext,
  parseSessionId,
  runInject,
} from '../src/inject.js';

let tmpRoot: string;
let homeDir: string;
let projectDir: string;
let origCwd: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-inject-'));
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

describe('parseSessionId', () => {
  it('从 JSON 中提取 session_id', () => {
    expect(parseSessionId('{"session_id":"s1","hook_event_name":"SessionStart"}')).toBe('s1');
  });
  it('无效输入返回 null', () => {
    expect(parseSessionId('')).toBeNull();
    expect(parseSessionId('not json')).toBeNull();
    expect(parseSessionId('{}')).toBeNull();
    expect(parseSessionId('{"session_id":""}')).toBeNull();
    expect(parseSessionId('{"session_id":123}')).toBeNull();
  });
});

describe('buildInjectContext', () => {
  it('没有 memory 时输出沉淀规则（保证新项目也能启动沉淀）', () => {
    const text = buildInjectContext([]);
    expect(text).toContain('## 记忆沉淀规则');
    expect(text).not.toContain('## 全局记忆');
    expect(text).not.toContain('## 项目记忆');
  });

  it('输出格式：分全局/项目两节，含沉淀规则与管理命令提示', () => {
    const g = store.addMemory('global', '全局内容', ['a', 'b']);
    const p = store.addMemory('project', '项目内容\n第二行');
    const text = buildInjectContext(store.listAllMemories());
    expect(text.startsWith('<flote>')).toBe(true);
    expect(text.endsWith('</flote>')).toBe(true);
    expect(text).toContain('# 共享记忆（Flote 自动注入）');
    expect(text).toContain('## 全局记忆');
    expect(text).toContain(`- [${g.id}] 全局内容 (tags: a, b)`);
    expect(text).toContain('## 项目记忆');
    expect(text).toContain(`- [${p.id}] 项目内容 第二行`);
    expect(text).toContain('## 记忆沉淀规则');
    expect(text).toContain('管理命令: flote list/add/search/edit/remove');
  });

  it('超过上限时按 updated 倒序截断并注明（沉淀规则为固定开销）', () => {
    const m1 = store.addMemory('global', 'x'.repeat(190) + '第一条');
    // 保证 updated 严格递增
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.now() + 1000));
    const m2 = store.addMemory('project', 'y'.repeat(190) + '第二条');
    vi.setSystemTime(new Date(Date.now() + 2000));
    const m3 = store.addMemory('global', 'z'.repeat(190) + '第三条');
    vi.useRealTimers();

    const full = buildInjectContext(store.listAllMemories());
    expect(full.length).toBeGreaterThan(400);

    const truncated = buildInjectContext(store.listAllMemories(), 400)!;
    expect(truncated).toContain('已截断，用 flote list 查看全部');
    expect(truncated).toContain('## 记忆沉淀规则');
    // 最新的 m3 一定被保留
    expect(truncated).toContain(m3.id);
    // 最旧的 m1 一定被丢弃
    expect(truncated).not.toContain(m1.id);
    expect(truncated).not.toContain(m2.id);
  });
});

describe('runInject', () => {
  it('没有任何 memory 时输出沉淀规则', async () => {
    const out = await captureStdout(() => runInject({ stdinData: '{"session_id":"s1"}' }));
    expect(out).toContain('## 记忆沉淀规则');
    expect(out).not.toContain('## 项目记忆');
  });

  it('正常输出记忆上下文', async () => {
    store.addMemory('project', '一些记忆');
    const out = await captureStdout(() => runInject({}));
    expect(out).toContain('<flote>');
    expect(out).toContain('一些记忆');
  });

  it('--once：同一 session_id 第二次无输出，marker 落盘', async () => {
    store.addMemory('project', '一些记忆');
    const first = await captureStdout(() =>
      runInject({ once: true, stdinData: '{"session_id":"s1"}' }),
    );
    expect(first).toContain('一些记忆');
    expect(fs.existsSync(path.join(homeDir, '.state', 'injected', 's1'))).toBe(true);
    expect(alreadyInjected('s1')).toBe(true);

    const second = await captureStdout(() =>
      runInject({ once: true, stdinData: '{"session_id":"s1"}' }),
    );
    expect(second).toBe('');

    // 不同 session 仍然注入
    const other = await captureStdout(() =>
      runInject({ once: true, stdinData: '{"session_id":"s2"}' }),
    );
    expect(other).toContain('一些记忆');
  });

  it('--once 无 session_id 时每次都注入', async () => {
    store.addMemory('project', '一些记忆');
    const a = await captureStdout(() => runInject({ once: true, stdinData: '' }));
    const b = await captureStdout(() => runInject({ once: true, stdinData: 'not json' }));
    expect(a).toContain('一些记忆');
    expect(b).toContain('一些记忆');
  });
});

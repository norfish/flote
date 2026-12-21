import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchSources } from '../src/sessions/watch.js';
import { acquireLock, openIndex, Writer } from '../src/sessions/index.js';
import { autoStatus, enabled, saveState, setAuto } from '../src/sessions/auto.js';
import { syncDoubao } from '../src/sessions/doubao.js';
import { syncLocal } from '../src/sessions/local.js';
import { recent, search, show } from '../src/sessions/query.js';
import type { Agent, Session } from '../src/sessions/model.js';

let home: string;
let db: ReturnType<typeof openIndex>;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-live-test-'));
  vi.stubEnv('FLOTE_HOME', path.join(home, '.flote'));
  for (const folder of ['.codex/sessions', '.codex/archived_sessions', '.dsh/sessions']) {
    fs.mkdirSync(path.join(home, folder), { recursive: true });
  }
  db = openIndex(true);
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('同一索引只有一个监听进程，每个来源独立加锁，进程关闭释放锁', () => {
  const first = acquireLock('watch')!;
  const local = acquireLock('codex')!;
  const other = acquireLock('doubao')!;
  try {
    expect(acquireLock('watch')).toBeNull();
    expect(acquireLock('codex')).toBeNull();
    expect(other).not.toBeNull();
    expect(recent(db, {})).toEqual([]);
  } finally {
    first.close();
    local.close();
    other.close();
  }
  const next = acquireLock('watch');
  expect(next).not.toBeNull();
  next!.close();
});

it('默认不开启，状态不泄漏会话内容，关闭后保留原有索引', async () => {
  expect(enabled()).toBe(false);
  const state = { pid: null, started: Date.now(), checks: { dsh: { started: 1, finished: 2, indexed: 3 } } };
  saveState(state);
  expect(autoStatus()).toMatchObject({ ...state, enabled: false, running: false });
  saveState({ pid: process.pid, started: 1, checks: {} });
  expect(autoStatus().running).toBe(false);
  await setAuto(false);
  expect(recent(db, {})).toEqual([]);
});

it('同一来源连续事件合并，在同步中写入的消息会补扫，所有来源可独立推进', async () => {
  vi.useFakeTimers();
  const events = new Map<string, (event: string, name: string) => void>();
  const closed = vi.fn();
  vi.spyOn(fs, 'watch').mockImplementation(((dir: string, _opts: object, fn: (event: string, name: string) => void) => {
    events.set(dir, fn);
    return Object.assign(new EventEmitter(), { close: closed });
  }) as typeof fs.watch);
  const c = new AbortController();
  const counts: Record<Agent, number> = { codex: 0, dsh: 0, doubao: 0 };
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const task = watchSources({
    home, signal: c.signal, pollMs: 500, settleMs: 20, cooldownMs: 50, fallbackMs: 120,
    async run(agent) {
      counts[agent]++;
      if (agent === 'codex' && counts[agent] === 1) await hold;
    },
  });
  try {
    expect(counts).toEqual({ codex: 1, dsh: 1, doubao: 1 });
    const write = events.get(path.join(home, '.codex/sessions'))!;
    for (let i = 0; i < 50; i++) write('change', 'rollout-1.jsonl');
    events.get(path.join(home, '.dsh/sessions'))!('rename', 'nested/session.v4.jsonl.zstd');
    await vi.advanceTimersByTimeAsync(70);
    expect(counts).toEqual({ codex: 1, dsh: 2, doubao: 1 });
    release();
    await vi.advanceTimersByTimeAsync(40);
    expect(counts.codex).toBe(2);
    await vi.advanceTimersByTimeAsync(400);
    expect(counts).toEqual({ codex: 3, dsh: 3, doubao: 2 });
  } finally {
    release();
    c.abort();
    await task;
  }
  await vi.advanceTimersByTimeAsync(800);
  expect(closed).toHaveBeenCalledTimes(4);
  expect(counts).toEqual({ codex: 3, dsh: 3, doubao: 2 });
});

it('系统拒绝监听时使用本地补扫，不会额外调用豆包', async () => {
  vi.useFakeTimers();
  vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('EMFILE'); });
  const c = new AbortController();
  const run = vi.fn(async (_agent: Agent) => {});
  const onMode = vi.fn();
  const task = watchSources({ home, signal: c.signal, pollMs: 500, fallbackMs: 30, run, onMode });
  await vi.advanceTimersByTimeAsync(65);
  c.abort();
  await task;
  expect(onMode).toHaveBeenCalledWith('codex', 'scan');
  expect(run.mock.calls.filter(([agent]) => agent === 'doubao')).toHaveLength(1);
  expect(run.mock.calls.filter(([agent]) => agent === 'dsh')).toHaveLength(3);
});

it('豆包仅刷新列表顶部、前移、新增或改名的会话，临时空导出不覆盖已知正文', async () => {
  const ids = Array.from({ length: 11 }, (_, i) => String(123456789000 + i));
  let list = ids.slice(0, 10).map(id => id + '  旧标题');
  let empty = false;
  const calls: string[] = [];
  const run = async (args: string[]) => {
    if (args[0] === '--list') return list.join('\n');
    calls.push(args[1]);
    if (empty && args[1] === ids[0]) return '[]';
    return '[{"query":"初始提问","response":"回答"}]';
  };
  await syncDoubao(db, { automatic: true }, run);
  calls.length = 0;
  empty = true;
  list[4] = ids[4] + '  新标题';
  list.splice(3,0,...list.splice(8,1));
  list.push(ids[10] + '  新话题');
  const report = await syncDoubao(db, { automatic: true }, run);
  expect(calls.sort()).toEqual([ids[0], ids[1], ids[4], ids[8], ids[10]].sort());
  expect(report.failed).toBe(1);
  expect(show(db, 'doubao:' + ids[0], {}).count).toBe(2);
  expect(search(db, '新话题', {})[0].id).toBe('doubao:' + ids[10]);
  expect(recent(db, { agent: 'doubao' })[3].id).toBe('doubao:' + ids[8]);
});

it('追加消息不重复重建原有 FTS 内容，改写和缩短时清除旧词', () => {
  const s: Session = {
    id: 'dsh:example', agent: 'dsh', title: '历史', workspace: '/work',
    messages: [{ role: 'user', time: 1, body: 'first-query' }],
  };
  const writer = new Writer(db, 'dsh');
  writer.put(s, '1');
  db.exec('CREATE TABLE removed(seq); CREATE TRIGGER audit AFTER DELETE ON messages BEGIN INSERT INTO removed VALUES(old.seq); END');
  s.messages.push({ role: 'assistant', time: 2, body: 'second-reply' });
  writer.put(s, '2');
  writer.put(s, '3');
  expect(db.prepare('SELECT * FROM removed').all()).toHaveLength(0);
  expect(search(db, 'first-query second-reply', {})).toHaveLength(1);
  s.messages[1].body = 'updated-content';
  writer.put(s, '4');
  expect(search(db, 'second-reply', {})).toEqual([]);
  expect(search(db, 'updated-content', {})).toHaveLength(1);
  s.messages.pop();
  writer.put(s, '5');
  expect(search(db, 'updated-content', {})).toEqual([]);
});

it('正在写入的文件暂时只有会话头时保留上次结果，停止后不写入后续记录', async () => {
  const dir = path.join(home, '.dsh/sessions/work/example');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  const header = JSON.stringify({ type: 'session', id: 'example' }) + '\n';
  const row = JSON.stringify({ type:'user/message', data:{ role:'user', source:{ kind:'user' }, content:'有用内容' } });
  fs.writeFileSync(file, header + row);
  await syncLocal(db, 'dsh', { automatic: true }, home);
  fs.writeFileSync(file, header);
  expect((await syncLocal(db, 'dsh', { automatic: true }, home)).failed).toBe(1);
  expect(search(db, '有用内容', {})).toHaveLength(1);
  fs.writeFileSync(file, header + row.replace('有用内容','后续内容'));
  const c = new AbortController();
  c.abort();
  await expect(syncLocal(db, 'dsh', { automatic: true, signal: c.signal }, home)).rejects.toThrow();
  expect(search(db, '后续内容', {})).toHaveLength(0);
});

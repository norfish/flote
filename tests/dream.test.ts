import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../src/store.js';
import {
  MAX_TRANSCRIPTS,
  buildDreamPrompt,
  buildPlist,
  cmdDream,
  dreamLockPath,
  isDreamRunning,
  parseSchedule,
  readDreamState,
  runDream,
  scanTranscripts,
  writeDreamLock,
  writeDreamState,
  type TranscriptRoot,
} from '../src/dream.js';

let tmpRoot: string;
let homeDir: string;
let projectDir: string;
let origCwd: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-dream-'));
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
  vi.restoreAllMocks();
});

/** 构造三个 agent 的假 transcript 根目录（放在 tmpRoot 下，与真实 home 隔离） */
function makeRoots(): { roots: TranscriptRoot[]; kimiFile: string; claudeDir: string; traeFile: string } {
  const kimiFile = path.join(tmpRoot, 'kimi-sessions', 'ws', 'sess1', 'agents', 'main', 'wire.jsonl');
  const claudeDir = path.join(tmpRoot, 'claude-projects', 'proj-a');
  const traeFile = path.join(tmpRoot, 'trae-sessions', '2026', '06', '09', 'rollout-x.jsonl');
  fs.mkdirSync(path.dirname(kimiFile), { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(path.dirname(traeFile), { recursive: true });
  const roots: TranscriptRoot[] = [
    {
      agent: 'kimi',
      root: path.join(tmpRoot, 'kimi-sessions'),
      match: (rel) => rel.endsWith('/agents/main/wire.jsonl'),
    },
    {
      agent: 'claude',
      root: path.join(tmpRoot, 'claude-projects'),
      match: (rel) => rel.endsWith('.jsonl'),
    },
    {
      agent: 'trae',
      root: path.join(tmpRoot, 'trae-sessions'),
      match: (rel) => path.posix.basename(rel).startsWith('rollout-') && rel.endsWith('.jsonl'),
    },
  ];
  return { roots, kimiFile, claudeDir, traeFile };
}

function touch(file: string, mtime: Date): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n', 'utf8');
  fs.utimesSync(file, mtime, mtime);
}

/** mock spawn：不真实启动 trae-cli */
function fakeSpawn() {
  return vi.fn(() => ({ pid: 43210, unref: () => {} })) as never;
}

describe('scanTranscripts', () => {
  it('按根目录规则匹配并按 mtime 过滤、倒序返回', () => {
    const { roots, kimiFile, claudeDir, traeFile } = makeRoots();
    const now = new Date();
    const old = new Date(Date.now() - 2 * 3600 * 1000);
    touch(kimiFile, now);
    touch(traeFile, new Date(Date.now() - 1000));
    touch(path.join(claudeDir, 'old.jsonl'), old);
    // trae 根目录下非 rollout 文件不匹配
    touch(path.join(tmpRoot, 'trae-sessions', '2026', '06', '09', 'other.jsonl'), now);
    // kimi 根目录下不符合层级的不匹配
    touch(path.join(tmpRoot, 'kimi-sessions', 'ws', 'random.jsonl'), now);

    const since = Date.now() - 3600 * 1000;
    const files = scanTranscripts(roots, since);
    expect(files.map((f) => f.path)).toEqual([kimiFile, traeFile]);
    expect(files.map((f) => f.agent)).toEqual(['kimi', 'trae']);
  });

  it('根目录不存在时跳过', () => {
    const roots: TranscriptRoot[] = [
      { agent: 'kimi', root: path.join(tmpRoot, 'not-exist'), match: () => true },
    ];
    expect(scanTranscripts(roots, 0)).toEqual([]);
  });
});

describe('buildDreamPrompt', () => {
  it('包含现有记忆、transcript 列表、两段任务和硬限制', () => {
    const m = store.addMemory('project', '构建用 tsc');
    const transcripts = [
      { agent: 'kimi', path: '/tmp/a/wire.jsonl', mtimeMs: Date.parse('2026-08-27T01:00:00Z') },
      { agent: 'trae', path: '/tmp/b/rollout-x.jsonl', mtimeMs: Date.parse('2026-08-27T02:00:00Z') },
    ];
    const text = buildDreamPrompt(store.listAllMemories(), transcripts, 3);
    expect(text.startsWith('<flote-dream>')).toBe(true);
    expect(text.endsWith('</flote-dream>')).toBe(true);
    expect(text).toContain('## 现有记忆（用于去重/合并）');
    expect(text).toContain(`${m.id}: 构建用 tsc`);
    expect(text).toContain('[kimi] /tmp/a/wire.jsonl');
    expect(text).toContain('[trae] /tmp/b/rollout-x.jsonl');
    expect(text).toContain('更早 3 个本次忽略');
    expect(text).toContain('## 任务一：提取');
    expect(text).toContain('## 任务二：整理');
    expect(text).toContain('≤500 字');
    expect(text).toContain('flote add');
    expect(text).toContain('flote edit');
    expect(text).toContain('flote remove');
  });

  it('没有记忆时注明暂无', () => {
    expect(buildDreamPrompt([], [], 0)).toContain('（暂无记忆）');
  });
});

describe('dream.json 状态读写', () => {
  it('写入后可读回；不存在时返回空对象', () => {
    expect(readDreamState()).toEqual({});
    writeDreamState({
      lastRunAt: '2026-08-27T01:00:00.000Z',
      lastStartedAt: '2026-08-27T01:00:00.000Z',
      lastPid: 123,
      transcriptCount: 5,
    });
    expect(readDreamState()).toEqual({
      lastRunAt: '2026-08-27T01:00:00.000Z',
      lastStartedAt: '2026-08-27T01:00:00.000Z',
      lastPid: 123,
      transcriptCount: 5,
    });
  });
});

describe('dream.lock 防并发', () => {
  it('锁中 pid 存活则判定运行中；进程已死或锁损坏则不阻塞', () => {
    expect(isDreamRunning(() => true)).toBe(false);
    writeDreamLock(1234);
    expect(fs.readFileSync(dreamLockPath(), 'utf8')).toBe('1234');
    expect(isDreamRunning(() => true)).toBe(true);
    expect(isDreamRunning(() => false)).toBe(false);
    fs.writeFileSync(dreamLockPath(), 'not-a-pid', 'utf8');
    expect(isDreamRunning(() => true)).toBe(false);
  });
});

describe('runDream 触发门槛', () => {
  it('距上次不足 24h 且无 --force → 跳过', () => {
    const now = new Date();
    writeDreamState({ lastRunAt: new Date(now.getTime() - 3600 * 1000).toISOString() });
    const spawnMock = fakeSpawn();
    const res = runDream({ now, spawn: spawnMock, pidAlive: () => false });
    expect(res.status).toBe('skipped-interval');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('没有新会话 → 跳过并更新 lastRunAt', () => {
    const { roots, kimiFile } = makeRoots();
    const now = new Date();
    touch(kimiFile, new Date(now.getTime() - 30 * 3600 * 1000));
    writeDreamState({ lastRunAt: new Date(now.getTime() - 25 * 3600 * 1000).toISOString() });
    const spawnMock = fakeSpawn();
    const res = runDream({ now, roots, spawn: spawnMock, pidAlive: () => false });
    expect(res.status).toBe('skipped-no-new');
    expect(spawnMock).not.toHaveBeenCalled();
    expect(readDreamState().lastRunAt).toBe(now.toISOString());
  });

  it('--force + 有新会话 → 后台派生 trae-cli 并写状态/锁', () => {
    const { roots, kimiFile } = makeRoots();
    const now = new Date();
    touch(kimiFile, now);
    writeDreamState({ lastRunAt: new Date(now.getTime() - 3600 * 1000).toISOString() });
    const spawnMock = vi.fn(() => ({ pid: 43210, unref: vi.fn() }));
    const res = runDream({ force: true, now, roots, spawn: spawnMock as never, pidAlive: () => false });
    expect(res).toMatchObject({ status: 'spawned', pid: 43210, transcriptCount: 1 });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      { detached: boolean; cwd: string },
    ];
    // trae-cli 会被解析为绝对路径（launchd 环境 PATH 极简）；存在性取决于本机安装，这里只断言文件名
    expect(path.basename(cmd)).toBe('trae-cli');
    expect(args[0]).toBe('exec');
    expect(args).toContain('--permission-mode');
    expect(args).toContain('bypass_permissions');
    expect(args).toContain('--skip-git-repo-check');
    expect(args).toContain('--ephemeral');
    const prompt = args[args.length - 1];
    expect(prompt).toContain('<flote-dream>');
    expect(prompt).toContain(kimiFile);
    expect(opts.detached).toBe(true);
    expect(opts.cwd).toBe(os.homedir());
    // PATH 已补全 node bin 目录，保证 dream Agent 能找到 mote
    expect((opts as unknown as { env: NodeJS.ProcessEnv }).env.PATH).toContain(
      path.dirname(process.execPath),
    );
    const state = readDreamState();
    expect(state.lastPid).toBe(43210);
    expect(state.transcriptCount).toBe(1);
    expect(state.lastRunAt).toBe(now.toISOString());
    expect(fs.readFileSync(dreamLockPath(), 'utf8')).toBe('43210');
  });

  it('已有 dream 在运行（锁中 pid 存活）→ 跳过', () => {
    writeDreamLock(9999);
    const spawnMock = fakeSpawn();
    const res = runDream({ force: true, spawn: spawnMock, pidAlive: () => true });
    expect(res.status).toBe('skipped-running');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('新会话超过 20 个时只覆盖最近 20 个并在 prompt 注明', () => {
    const { roots, claudeDir } = makeRoots();
    const now = new Date();
    const total = MAX_TRANSCRIPTS + 5;
    for (let i = 0; i < total; i++) {
      touch(path.join(claudeDir, `s${String(i).padStart(2, '0')}.jsonl`), new Date(now.getTime() - i * 1000));
    }
    const spawnMock = vi.fn(() => ({ pid: 1, unref: vi.fn() }));
    const res = runDream({ force: true, now, roots, spawn: spawnMock as never, pidAlive: () => false });
    expect(res).toMatchObject({ status: 'spawned', transcriptCount: MAX_TRANSCRIPTS });
    const callArgs = (spawnMock.mock.calls[0] as unknown as [string, string[]])[1];
    const prompt = callArgs[callArgs.length - 1];
    expect(prompt).toContain(`仅列出最近 ${MAX_TRANSCRIPTS} 个，更早 5 个本次忽略`);
    // 最新 20 个在列，最旧 5 个不在
    expect(prompt).toContain('s00.jsonl');
    expect(prompt).toContain('s19.jsonl');
    expect(prompt).not.toContain('s20.jsonl');
  });
});

describe('plist 生成', () => {
  it('包含绝对路径的 node + cli.js 和正确的触发时间', () => {
    const plist = buildPlist({ hour: 9, minute: 5 });
    expect(plist).toContain(`<string>${process.execPath}</string>`);
    expect(path.isAbsolute(process.execPath)).toBe(true);
    const cliLine = plist.match(/<string>([^<]*cli\.js)<\/string>/)?.[1];
    expect(cliLine).toBeDefined();
    expect(path.isAbsolute(cliLine as string)).toBe(true);
    expect(plist).toContain('<integer>9</integer>');
    expect(plist).toContain('<integer>5</integer>');
    expect(plist).toContain('com.flote.dream');
    expect(plist).toContain(path.join(homeDir, '.state', 'dream.log'));
  });
});

describe('parseSchedule', () => {
  it('解析 HH:MM，非法输入返回 null', () => {
    expect(parseSchedule('21:47')).toEqual({ hour: 21, minute: 47 });
    expect(parseSchedule('9:05')).toEqual({ hour: 9, minute: 5 });
    expect(parseSchedule('24:00')).toBeNull();
    expect(parseSchedule('12:60')).toBeNull();
    expect(parseSchedule('abc')).toBeNull();
    expect(parseSchedule('1:2')).toBeNull();
  });
});

describe('cmdDream 选项分发', () => {
  it('--status 输出状态信息', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    cmdDream({ status: true });
    expect(process.exitCode).toBeUndefined();
    expect(log.mock.calls[0][0]).toContain('上次整理：从未');
  });

  it('互斥选项报错', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    cmdDream({ install: true, uninstall: true });
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('不能同时使用'));

    process.exitCode = undefined;
    cmdDream({ status: true, force: true });
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    cmdDream({ at: '21:47' });
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('--at 只能与 --install'));
  });

  it('--install 搭配非法 --at 报错且不安装', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    cmdDream({ install: true, at: '25:00' });
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('HH:MM'));
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { globalHome, listAllMemories, type Memory } from './store.js';

/** dream 的 LLM 执行者（以后可扩展其他执行者） */
export const TRAEC_CLI = 'trae-cli';

/**
 * 解析 trae-cli 可执行文件路径。launchd 环境 PATH 极简（/usr/bin:/bin:...），
 * 找不到 ~/.local/bin 下的 trae-cli，所以按常见位置探测，最后回退裸命令名。
 */
export function resolveTraeCli(home: string = os.homedir()): string {
  const candidates = [
    path.join(home, '.local', 'bin', TRAEC_CLI),
    path.join('/usr', 'local', 'bin', TRAEC_CLI),
    path.join('/opt', 'homebrew', 'bin', TRAEC_CLI),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return TRAEC_CLI;
}

/**
 * 为 dream 子进程补全 PATH：launchd 环境 PATH 极简，dream Agent 执行 `flote` 时需要
 * 能找到 node 所在 bin 目录（flote 通常与 node 同目录，如 nvm）和 ~/.local/bin。
 */
export function enrichedEnv(): NodeJS.ProcessEnv {
  const extra = [path.dirname(process.execPath), path.join(os.homedir(), '.local', 'bin')];
  const current = process.env.PATH ?? '';
  return { ...process.env, PATH: [...extra, current].join(':') };
}
/** 触发门槛：距上次整理至少 24 小时 */
export const MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 单次整理最多覆盖的新会话数 */
export const MAX_TRANSCRIPTS = 20;
/** 默认定时时间：21:47（避开整点） */
export const DEFAULT_SCHEDULE = { hour: 21, minute: 47 };
/** 日志保留最近 N 次运行 */
const LOG_KEEP_RUNS = 10;
const RUN_HEADER = '===== dream run ';

export interface TranscriptRoot {
  agent: string;
  root: string;
  /** 判断 root 下的相对路径（posix 分隔）是否为会话 transcript */
  match: (rel: string) => boolean;
}

/** 默认 transcript 根目录；根目录不存在时扫描自动跳过 */
export function defaultTranscriptRoots(home: string = os.homedir()): TranscriptRoot[] {
  return [
    {
      agent: 'kimi',
      root: path.join(home, '.kimi-code', 'sessions'),
      match: (rel) => rel.endsWith('/agents/main/wire.jsonl'),
    },
    {
      agent: 'claude',
      root: path.join(home, '.claude', 'projects'),
      match: (rel) => rel.endsWith('.jsonl'),
    },
    {
      agent: 'trae',
      root: path.join(home, '.trae', 'cli', 'sessions'),
      match: (rel) => path.posix.basename(rel).startsWith('rollout-') && rel.endsWith('.jsonl'),
    },
  ];
}

export interface TranscriptFile {
  agent: string;
  path: string;
  mtimeMs: number;
}

/** 扫描各根目录下 mtime > sinceMs 的 transcript，按时间倒序返回（不截断，调用方决定上限） */
export function scanTranscripts(roots: TranscriptRoot[], sinceMs: number): TranscriptFile[] {
  const found: TranscriptFile[] = [];
  for (const r of roots) {
    if (!fs.existsSync(r.root)) continue;
    walkTranscripts(r.root, r, 0, sinceMs, found);
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function walkTranscripts(
  dir: string,
  root: TranscriptRoot,
  depth: number,
  sinceMs: number,
  out: TranscriptFile[],
): void {
  if (depth > 6) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      walkTranscripts(p, root, depth + 1, sinceMs, out);
    } else if (e.isFile()) {
      const rel = path.relative(root.root, p).split(path.sep).join('/');
      if (!root.match(rel)) continue;
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs > sinceMs) out.push({ agent: root.agent, path: p, mtimeMs: st.mtimeMs });
      } catch {
        // 文件可能在扫描过程中被删除
      }
    }
  }
}

export interface DreamState {
  lastRunAt?: string;
  lastStartedAt?: string;
  lastPid?: number;
  transcriptCount?: number;
}

function stateDir(): string {
  return path.join(globalHome(), '.state');
}

export function dreamStatePath(): string {
  return path.join(stateDir(), 'dream.json');
}

export function readDreamState(): DreamState {
  try {
    return JSON.parse(fs.readFileSync(dreamStatePath(), 'utf8')) as DreamState;
  } catch {
    return {};
  }
}

export function writeDreamState(state: DreamState): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(dreamStatePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function dreamLockPath(): string {
  return path.join(stateDir(), 'dream.lock');
}

export function dreamLogPath(): string {
  return path.join(stateDir(), 'dream.log');
}

export type PidAliveFn = (pid: number) => boolean;

const defaultPidAlive: PidAliveFn = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** 锁文件存在且其中 pid 对应进程仍存活 → 有 dream 任务在运行 */
export function isDreamRunning(pidAlive: PidAliveFn = defaultPidAlive): boolean {
  try {
    const pid = Number(fs.readFileSync(dreamLockPath(), 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid);
  } catch {
    return false;
  }
}

/** 写入运行锁（记录子进程 pid）；写锁失败不阻塞主流程 */
export function writeDreamLock(pid: number): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(dreamLockPath(), String(pid), 'utf8');
  } catch {
    // 锁写失败不影响整理本身
  }
}

function formatExisting(m: Memory): string {
  const scope = m.scope === 'global' ? '全局' : `项目${m.branch ? `@${m.branch}` : ''}`;
  const tags = m.tags.length ? ` (tags: ${m.tags.join(', ')})` : '';
  return `- [${scope}] ${m.id}: ${m.content.replace(/\s*\n+\s*/g, ' ').trim()}${tags}`;
}

/** 构建 dream 指引：现有记忆 + 新会话 transcript 列表 + 「提取」「整理」两段任务 */
export function buildDreamPrompt(
  memories: Memory[],
  transcripts: TranscriptFile[],
  omitted: number,
): string {
  const lines: string[] = [
    '<flote-dream>',
    '# 定时记忆整理任务（dream）',
    '',
    '你是后台无人值守的记忆整理 Agent：批量回顾近期新会话，提取值得保留的记忆并维护记忆库整洁。',
    '没有人工交互：不要只描述计划或等待确认，立即开始逐个阅读 transcript 并执行下面两个任务，全部完成后输出总结再结束。',
    '',
    '## 现有记忆（用于去重/合并）',
  ];
  if (memories.length) {
    for (const m of memories) lines.push(formatExisting(m));
  } else {
    lines.push('（暂无记忆）');
  }
  lines.push('', '## 新增会话 transcript（JSONL 格式，每行一条消息）');
  for (const t of transcripts) {
    lines.push(`- [${t.agent}] ${t.path}（${new Date(t.mtimeMs).toISOString()}）`);
  }
  if (omitted > 0) lines.push(`（新会话较多，仅列出最近 ${transcripts.length} 个，更早 ${omitted} 个本次忽略）`);
  lines.push(
    '',
    '## 任务一：提取',
    '逐个阅读上述 transcript 回顾会话内容，只提取以下类型：',
    '1. 用户偏好/习惯（回复语言、风格、工作流）',
    '2. 项目或分支级决策及其原因（技术选型、方案权衡、约束条件）',
    '3. 排查得到的非显然结论（代码和文档里查不到的坑）',
    '4. 用户反复纠正你的点',
    '不要提取：一次性任务细节、代码结构、报错现场、可从代码/AGENTS.md/git 历史获得的信息。',
    '写入方式：全新记忆用 `flote add [-g] [-t tags] "..."`（用户偏好类用 -g，项目/分支相关默认项目作用域）；',
    '写入项目记忆前，先 `cd` 到该会话 transcript 中记录的项目目录（如 session_meta 的 cwd 字段）再执行 flote 命令，',
    '确保记忆落到正确的项目/分支作用域；无法确定项目目录的一律用 -g 写全局。',
    '与现有记忆相关但更准确/完整的用 `flote edit <id> --content "..."`；已被覆盖的跳过。',
    '',
    '## 任务二：整理',
    '- 相似/重复的记忆合并为一条（edit 保留信息更全的条目，remove 另一条）',
    '- 内容过期但仍有价值的用 `flote edit` 更新',
    '- 已完全失效的用 `flote remove <id>` 删除',
    '',
    '## 硬限制',
    '每条 ≤500 字、项目每分支 ≤20 条、全局 ≤50 条、重复/包含关系会被拒绝（被拒时改用 edit 或放弃）。',
    '只通过 flote 命令读写记忆，不要改动其他文件。',
    '完成后输出一段简短总结（提取了几条、合并/更新/删除了几条）。',
    '</flote-dream>',
  );
  return lines.join('\n');
}

/** 写入一次运行的日志头，并把日志截断到最近 LOG_KEEP_RUNS 次运行 */
function appendLogHeader(now: Date): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  const log = dreamLogPath();
  let existing = '';
  try {
    existing = fs.readFileSync(log, 'utf8');
  } catch {
    // 还没有日志文件
  }
  let kept = '';
  if (existing) {
    const runs = existing.split(new RegExp(`(?=^${RUN_HEADER})`, 'm')).filter(Boolean);
    kept = runs.slice(-(LOG_KEEP_RUNS - 1)).join('');
  }
  fs.writeFileSync(log, `${kept}${RUN_HEADER}${now.toISOString()} =====\n`, 'utf8');
}

export interface DreamDeps {
  /** 测试用：替换 spawn，避免真实启动 trae-cli */
  spawn?: typeof spawn;
  /** 测试用：替换 pid 存活检查 */
  pidAlive?: PidAliveFn;
  /** 测试用：替换 transcript 根目录列表 */
  roots?: TranscriptRoot[];
  /** 测试用：固定当前时间 */
  now?: Date;
}

export type DreamStatus = 'spawned' | 'skipped-running' | 'skipped-interval' | 'skipped-no-new';

export interface DreamResult {
  status: DreamStatus;
  pid?: number;
  transcriptCount?: number;
}

/**
 * 触发一次 dream 整理：先过触发门槛（运行锁 / 24h 间隔 / 有无新会话），
 * 通过后 detached 派生 `trae-cli exec --permission-mode bypass_permissions` 后台执行，
 * 输出追加到 dream.log，状态写 dream.json，锁文件记录子进程 pid。
 */
export function runDream(opts: { force?: boolean } & DreamDeps = {}): DreamResult {
  const now = opts.now ?? new Date();
  const pidAlive = opts.pidAlive ?? defaultPidAlive;
  if (isDreamRunning(pidAlive)) {
    console.log('已有 dream 任务在运行中，跳过本次');
    return { status: 'skipped-running' };
  }
  const state = readDreamState();
  const lastRunMs = state.lastRunAt ? Date.parse(state.lastRunAt) : 0;
  if (!opts.force && now.getTime() - lastRunMs < MIN_INTERVAL_MS) {
    console.log(`距上次整理不足 24 小时（上次：${state.lastRunAt ?? '从未'}），跳过；可用 --force 强制`);
    return { status: 'skipped-interval' };
  }
  const roots = opts.roots ?? defaultTranscriptRoots();
  const all = scanTranscripts(roots, lastRunMs);
  if (!all.length) {
    writeDreamState({ ...state, lastRunAt: now.toISOString() });
    console.log('没有新增会话，跳过本次整理');
    return { status: 'skipped-no-new' };
  }
  const transcripts = all.slice(0, MAX_TRANSCRIPTS);
  const prompt = buildDreamPrompt(listAllMemories(), transcripts, all.length - transcripts.length);
  appendLogHeader(now);
  const logFd = fs.openSync(dreamLogPath(), 'a');
  let child;
  try {
    const spawnFn = opts.spawn ?? spawn;
    // --skip-git-repo-check：cwd 是 home 目录，非 git 仓库也不被拒；
    // --ephemeral：dream 自己的会话不落盘，避免下次扫描把自己的整理会话当成"新会话"
    child = spawnFn(
      resolveTraeCli(),
      ['exec', '--permission-mode', 'bypass_permissions', '--skip-git-repo-check', '--ephemeral', prompt],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        cwd: os.homedir(),
        env: enrichedEnv(),
      },
    );
  } finally {
    fs.closeSync(logFd);
  }
  child.unref();
  const pid = child.pid ?? 0;
  writeDreamLock(pid);
  writeDreamState({
    lastRunAt: now.toISOString(),
    lastStartedAt: now.toISOString(),
    lastPid: pid,
    transcriptCount: transcripts.length,
  });
  console.log(
    `已在后台启动 dream 整理（pid ${pid}，覆盖 ${transcripts.length} 个新会话），日志：${dreamLogPath()}`,
  );
  return { status: 'spawned', pid, transcriptCount: transcripts.length };
}

// ---------- launchd 定时任务 ----------

export const LAUNCHD_LABEL = 'com.flote.dream';

export function plistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

/** dist/cli.js 的绝对路径（launchd 环境 PATH 极简，必须用绝对路径，不能写 flote） */
export function cliEntryPath(): string {
  return fileURLToPath(new URL('./cli.js', import.meta.url));
}

export interface Schedule {
  hour: number;
  minute: number;
}

/** 解析 HH:MM，非法返回 null */
export function parseSchedule(at: string): Schedule | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(at.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

export function buildPlist(schedule: Schedule = DEFAULT_SCHEDULE): string {
  const log = dreamLogPath();
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${cliEntryPath()}</string>
    <string>dream</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${schedule.hour}</integer>
    <key>Minute</key>
    <integer>${schedule.minute}</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

type ExecFn = typeof execFileSync;

/** 安装/更新 launchd 每日定时任务（幂等：已安装则先 bootout 再装），仅 macOS */
export function installDream(schedule: Schedule = DEFAULT_SCHEDULE, exec: ExecFn = execFileSync): void {
  if (process.platform !== 'darwin') {
    throw new Error('--install 目前仅支持 macOS（launchd）；其他平台请改用 crontab，见 README');
  }
  const plist = plistPath();
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, buildPlist(schedule), 'utf8');
  const uid = String(exec('id', ['-u'], { encoding: 'utf8' })).trim();
  try {
    exec('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' });
  } catch {
    // 之前未安装过
  }
  try {
    exec('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'inherit' });
  } catch {
    exec('launchctl', ['load', plist], { stdio: 'inherit' });
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  console.log(`已安装每日定时整理（${pad(schedule.hour)}:${pad(schedule.minute)}）：${plist}`);
}

/** 卸载 launchd 定时任务 */
export function uninstallDream(exec: ExecFn = execFileSync): void {
  const plist = plistPath();
  if (process.platform === 'darwin' && fs.existsSync(plist)) {
    try {
      const uid = String(exec('id', ['-u'], { encoding: 'utf8' })).trim();
      exec('launchctl', ['bootout', `gui/${uid}`, plist], { stdio: 'ignore' });
    } catch {
      // 未在运行也没关系
    }
  }
  fs.rmSync(plist, { force: true });
  console.log('已卸载定时整理任务');
}

/** dream 状态摘要：上次运行、运行锁、定时任务 */
export function dreamStatus(pidAlive: PidAliveFn = defaultPidAlive): string {
  const state = readDreamState();
  const lines = [`上次整理：${state.lastRunAt ?? '从未'}`];
  if (state.lastPid !== undefined) {
    lines.push(`上次进程：pid ${state.lastPid}${isDreamRunning(pidAlive) ? '（仍在运行）' : ''}`);
  }
  if (state.transcriptCount !== undefined) lines.push(`上次覆盖新会话数：${state.transcriptCount}`);
  const plist = plistPath();
  lines.push(
    fs.existsSync(plist)
      ? `定时任务：已安装（${plist}）`
      : '定时任务：未安装（可用 flote dream --install 安装）',
  );
  lines.push(`日志：${dreamLogPath()}`);
  return lines.join('\n');
}

export interface DreamCommandOptions {
  force?: boolean;
  install?: boolean;
  at?: string;
  uninstall?: boolean;
  status?: boolean;
}

/** `flote dream` 命令入口：分发 --install / --uninstall / --status / 手动触发 */
export function cmdDream(opts: DreamCommandOptions): void {
  const modes = [opts.install, opts.uninstall, opts.status].filter(Boolean).length;
  if (modes > 1) {
    console.error('--install / --uninstall / --status 不能同时使用');
    process.exitCode = 1;
    return;
  }
  if (opts.force && modes > 0) {
    console.error('--force 只能用于手动触发，不能与 --install / --uninstall / --status 同用');
    process.exitCode = 1;
    return;
  }
  if (opts.at !== undefined && !opts.install) {
    console.error('--at 只能与 --install 一起使用');
    process.exitCode = 1;
    return;
  }
  if (opts.status) {
    console.log(dreamStatus());
    return;
  }
  if (opts.uninstall) {
    uninstallDream();
    return;
  }
  if (opts.install) {
    let schedule = DEFAULT_SCHEDULE;
    if (opts.at !== undefined) {
      const parsed = parseSchedule(opts.at);
      if (!parsed) {
        console.error(`--at 时间格式应为 HH:MM，收到：${opts.at}`);
        process.exitCode = 1;
        return;
      }
      schedule = parsed;
    }
    try {
      installDream(schedule);
    } catch (e) {
      console.error(`安装失败：${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
    return;
  }
  runDream({ force: opts.force });
}

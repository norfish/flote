import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { globalHome } from '../store.js';
import { indexPath, openIndex } from './index.js';
import type { Agent } from './model.js';
import { FALLBACK_MS, POLL_MS } from './watch.js';

export interface Check {
  started: number;
  finished?: number;
  indexed?: number;
  failed?: number;
  error?: string;
}

export interface LiveState {
  pid: number | null;
  started: number;
  checks: Partial<Record<Agent, Check>>;
  modes?: Partial<Record<Agent, 'watch' | 'scan'>>;
}

function file(name: string) {
  return path.join(path.dirname(indexPath()), name);
}

export function enabled(): boolean {
  return fs.existsSync(file('auto.enabled'));
}

export function saveState(state: LiveState) {
  const temp = file('auto-state.' + process.pid + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, file('auto-state.json'));
}

export function autoStatus() {
  let state: LiveState = { pid: null, started: 0, checks: {} };
  try {
    const saved = JSON.parse(fs.readFileSync(file('auto-state.json'), 'utf8'));
    if (saved?.checks && typeof saved.checks === 'object' && Number.isFinite(saved.started)) state = saved;
  } catch { /* 尚未启动过 */ }
  let running = false;
  // 重启后 PID 可能被无关进程复用。每轮补扫都会更新状态，最终由独占锁防重。
  const latest = Math.max(state.started, ...Object.values(state.checks).map(c => c?.finished ?? c?.started ?? 0));
  if (state.pid && Number.isSafeInteger(state.pid) && state.pid > 0 && Date.now() - latest < 3 * POLL_MS) {
    try {
      process.kill(state.pid, 0);
      running = true;
    } catch (error) {
      running = (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
  return { ...state, enabled: enabled(), running, pollSeconds: POLL_MS / 1000, fallbackSeconds: FALLBACK_MS / 1000 };
}

// 由 Flote 的 CLI / MCP 入口恢复已开启的索引器，独立于会话 stdin 和 MCP 的 stdio。
export function ensureAutoSync(): void {
  if (!enabled() || autoStatus().running) return;
  const worker = fileURLToPath(new URL('./auto-worker.js', import.meta.url));
  if (!fs.existsSync(worker)) return;
  const home = os.homedir();
  const env: NodeJS.ProcessEnv = { HOME: home, FLOTE_HOME: path.resolve(globalHome()) };
  for (const key of ['USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'VOLTA_HOME']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = [...new Set([
    ...(process.env.PATH ?? '').split(path.delimiter)
      .filter(dir => path.isAbsolute(dir) && !dir.includes('/node_modules/.bin')),
    path.dirname(process.execPath), path.join(home, '.volta/bin'), path.join(home, '.local/bin'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
  ])].join(path.delimiter);
  const child = spawn(process.execPath, [worker], { cwd: home, env, detached: true, stdio: 'ignore' });
  child.on('error', () => { /* 启动失败时保留旧索引，普通查询和注入仍可用。 */ });
  child.unref();
}

export async function setAuto(on: boolean) {
  if (on) {
    openIndex(true).close();
    fs.writeFileSync(file('auto.enabled'), 'on\n', { mode: 0o600 });
    ensureAutoSync();
  } else {
    fs.rmSync(file('auto.enabled'), { force: true });
  }
  for (let i = 0; i < 80; i++) {
    const info = autoStatus();
    if (info.running === on) return info;
    await delay(100);
  }
  throw new Error(on ? '索引进程未就绪，请检查 Flote 目录写权限和 Node 版本' : '已关闭自动同步，索引进程还在退出');
}

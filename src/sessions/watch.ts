import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENTS, type Agent } from './model.js';

export const POLL_MS = 5 * 60 * 1000;
export const FALLBACK_MS = 30000;
const COALESCE_MS = 3000;
const COOLDOWN_MS = 12000;

interface WatchOptions {
  signal: AbortSignal;
  run: (agent: Agent) => Promise<void>;
  home?: string;
  pollMs?: number;
  settleMs?: number;
  cooldownMs?: number;
  fallbackMs?: number;
  onMode?: (agent: 'codex' | 'dsh', mode: 'watch' | 'scan') => void;
}

// 各来源独立处理。连续写入合并成一次扫描，同步期间收到的新事件在结束后补一次。
export async function watchSources({
  signal, run, home = os.homedir(), pollMs = POLL_MS,
  settleMs = COALESCE_MS, cooldownMs = COOLDOWN_MS, fallbackMs = FALLBACK_MS, onMode,
}: WatchOptions): Promise<void> {
  if (signal.aborted) return;
  const pending = new Map<Agent, NodeJS.Timeout>();
  const active = new Map<Agent, Promise<void>>();
  const changed = new Set<Agent>();
  const next = new Map<Agent, number>();
  const watchers = new Map<string, fs.FSWatcher>();
  const sources = {
    codex: [path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions'), path.join(home, '.codex')],
    dsh: [path.join(home, '.dsh', 'sessions')],
  };
  const degraded = new Set<Agent>();

  function updateMode(agent: 'codex' | 'dsh') {
    const paths = sources[agent];
    const healthy = watchers.has(paths[0]) && paths.every(dir => !fs.existsSync(dir) || watchers.has(dir));
    if (healthy) degraded.delete(agent);
    else degraded.add(agent);
    onMode?.(agent, healthy ? 'watch' : 'scan');
  }

  function start(agent: Agent) {
    if (signal.aborted) return;
    clearTimeout(pending.get(agent));
    pending.delete(agent);
    if (active.has(agent)) {
      changed.add(agent);
      return;
    }
    next.set(agent, Date.now() + cooldownMs);
    active.set(agent, run(agent).finally(() => {
      active.delete(agent);
      if (changed.delete(agent)) queue(agent);
    }));
  }

  function queue(agent: Agent) {
    if (signal.aborted || pending.has(agent)) return;
    const wait = Math.max(settleMs, (next.get(agent) ?? 0) - Date.now());
    pending.set(agent, setTimeout(() => start(agent), wait));
  }

  function attach(agent: 'codex' | 'dsh', dir: string, titles = false) {
    if (watchers.has(dir) || !fs.existsSync(dir)) return;
    try {
      const watcher = fs.watch(dir, { recursive: !titles }, (event, filename) => {
        if (filename && (titles ? filename !== 'session_index.jsonl' :
          event !== 'rename' && !/\.jsonl(?:\.zstd?)?$/.test(filename))) return;
        queue(agent);
      });
      watchers.set(dir, watcher);
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(dir);
        updateMode(agent);
      });
    } catch {
      // 目录还未创建或系统不支持递归监听时，下一轮补扫仍可发现变更。
    }
  }

  function check() {
    for (const agent of ['codex', 'dsh'] as const) {
      for (const dir of sources[agent]) attach(agent, dir, dir === path.join(home, '.codex'));
      updateMode(agent);
    }
    for (const agent of AGENTS) {
      if (!active.has(agent)) start(agent);
    }
  }

  const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  const timer = setInterval(check, pollMs);
  const fallback = setInterval(() => {
    for (const agent of degraded) if (!active.has(agent)) start(agent);
  }, fallbackMs);
  check();
  await stopped;
  clearInterval(timer);
  clearInterval(fallback);
  for (const job of pending.values()) clearTimeout(job);
  for (const watcher of watchers.values()) watcher.close();
  await Promise.allSettled(active.values());
}

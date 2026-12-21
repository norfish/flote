import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { Writer } from './index.js';
import { addText, clean, failed, report, type Session, type SyncOptions } from './model.js';

type Local = 'codex' | 'dsh';
interface Source {
  file: string;
  signature: string;
  priority: number;
}

function files(dir: string, depth: number): string[] {
  if (!fs.existsSync(dir)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth) result.push(...files(file, depth - 1));
    else if (entry.isFile()) result.push(file);
  }
  return result;
}

function discover(agent: Local, home: string) {
  const root = path.join(home, '.' + agent);
  const paths = agent === 'codex'
    ? [...files(path.join(root, 'sessions'), 4), ...files(path.join(root, 'archived_sessions'), 4)]
    : files(path.join(root, 'sessions'), 2);
  const sources = new Map<string, Source>();
  for (const file of paths) {
    const name = path.basename(file);
    const match = agent === 'codex'
      ? name.match(/^rollout-.*?([a-f\d-]{36})\.jsonl(?:\.zstd?)?$/i)
      : name.match(/^session(?:\.v(\d+))?\.jsonl(?:\.zstd?)?$/);
    if (!match) continue;
    const id = agent + ':' + (agent === 'codex' ? match[1] : path.basename(path.dirname(file)));
    const { mtimeMs, size } = fs.statSync(file);
    const priority = agent === 'codex' ? mtimeMs : Number(match[1] || 0);
    if ((sources.get(id)?.priority ?? -1) > priority) continue;
    sources.set(id, { file, signature: [name, size, mtimeMs].join(':'), priority });
  }
  return sources;
}

// DSH 每次追加都可能产生一个独立的 Zstd 帧。使用流式 zstd CLI 解完整个文件。
async function* lines(file: string) {
  const compressed = /\.zstd?$/.test(file);
  const child = compressed ? spawn('zstd', ['-qdc', '--', file], { stdio: ['ignore', 'pipe', 'ignore'] }) : null;
  const exit = child && new Promise<number | string | null>(resolve => {
    child.on('error', e => resolve((e as NodeJS.ErrnoException).code ?? 'error'));
    child.on('close', code => resolve(code));
  });
  const input = child?.stdout ?? fs.createReadStream(file);
  const rows = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rows) yield line;
    if (exit) {
      const code = await exit;
      if (code === 'ENOENT') throw new Error('未找到 zstd 命令');
      if (code !== 0) throw new Error('Zstd 解压失败');
    }
  } finally {
    rows.close();
    input.destroy();
    if (child && child.exitCode === null) child.kill();
  }
}

function millis(value: string | number | undefined): number | null {
  const n = typeof value === 'string' ? Date.parse(value) : value;
  return n != null && Number.isFinite(n) ? n : null;
}

function plain(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(p => ['text', 'Text', 'input_text', 'output_text'].includes(p?.type) && typeof p.text === 'string')
    .map(p => p.text).join('\n');
}

function userText(content: unknown): string {
  const body = plain(content).trim();
  if (/^(# AGENTS\.md instructions|<(?:environment_context|user_instructions|permissions instructions|turn_aborted|local-command-|command-name|heartbeat|realtime_delegation|in-app-browser-context|subagent_notification|system-reminder|skills_instructions)\b)/i.test(body)) return '';
  return body.replace(/^# Context from my IDE setup:[\s\S]*?## My request for Codex:\s*/i, '');
}

function record(line: string) {
  try { return JSON.parse(line); } catch { throw new Error('会话中存在不完整的 JSON 行'); }
}

export async function parseLocal(agent: Local, id: string, file: string): Promise<Session> {
  const s: Session = { agent, id, messages: [], title: '', workspace: null };
  const legacy: Session = { ...s, messages: [] };
  const fallback: Session = { ...s, messages: [] };
  const seen = new Set<string>();
  let header = false;
  let hasEvents = false;
  for await (const line of lines(file)) {
    if (!line.trim()) continue;
    if (!header) {
      const row = record(line);
      const meta = agent === 'codex' ? row.payload : row;
      if (row.type !== (agent === 'codex' ? 'session_meta' : 'session') || !meta?.id ||
          agent + ':' + meta.id !== id) throw new Error('会话头与文件 ID 不符');
      header = true;
      if (meta.parent_thread_id || meta.source?.subagent || meta.delegationDepth > 0) return s;
      s.workspace = typeof meta.cwd === 'string' ? clean(meta.cwd) : null;
      continue;
    }

    // 先过滤大型工具结果、推理和二进制数据，再按事件和角色白名单取文本。
    const head = line.slice(0, 480);
    if (agent === 'dsh') {
      if (!/user\/message|assistant\/message|session\/title/.test(head)) continue;
      const r = record(line);
      if (r.type === 'session/title' && typeof r.data?.title === 'string') s.title = r.data.title;
      if (!['user/message', 'assistant/message'].includes(r.type)) continue;
      const m = r.data?.message ?? r.data;
      if (!m || (m.id && seen.has(m.id))) continue;
      if (m.id) seen.add(m.id);
      if (r.type === 'user/message' && m.source?.kind === 'user' && m.role === 'user') {
        addText(s, 'user', userText(m.content), millis(r.time));
      } else if (r.type === 'assistant/message' && m.role === 'assistant' && m.source?.kind === 'model') {
        addText(s, 'assistant', plain(m.content), millis(r.time));
      }
    } else {
      if (!/UserMessage|AgentMessage|user_message|agent_message/.test(head) &&
          (hasEvents || !head.includes('response_item') || !head.includes('"message"'))) continue;
      const r = record(line);
      const p = r.payload;
      if (!p) continue;
      const time = millis(r.timestamp);
      if (r.type === 'event_msg' && p.type === 'item_completed') {
        const item = p.item;
        if (!item || !['UserMessage', 'AgentMessage'].includes(item.type)) continue;
        hasEvents = true;
        if (item.id && seen.has(item.id)) continue;
        if (item.id) seen.add(item.id);
        if (item.type === 'UserMessage') addText(s, 'user', userText(item.content), time);
        else if (!item.phase || item.phase === 'final_answer') addText(s, 'assistant', plain(item.content), time);
      } else if (r.type === 'event_msg' && !hasEvents) {
        if (p.type === 'user_message') addText(legacy, 'user', userText(p.message), time);
        if (p.type === 'agent_message' && (!p.phase || p.phase === 'final_answer')) {
          addText(legacy, 'assistant', p.message, time);
        }
      } else if (!hasEvents && !legacy.messages.length && r.type === 'response_item' && p.type === 'message') {
        if (p.role === 'user') addText(fallback, 'user', userText(p.content), time);
        if (p.role === 'assistant' && (!p.phase || p.phase === 'final_answer')) {
          addText(fallback, 'assistant', plain(p.content), time);
        }
      }
    }
  }
  if (!header) throw new Error('会话文件为空');
  if (!hasEvents && agent === 'codex') s.messages = legacy.messages.length ? legacy.messages : fallback.messages;
  return s;
}

// Codex 重命名会话时通常只改标题索引，不需要重新解压对话。
function readCodexTitles(home: string): Map<string, string> {
  const file = path.join(home, '.codex', 'session_index.jsonl');
  const titles = new Map<string, string>();
  if (!fs.existsSync(file)) return titles;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const { id, thread_name } = JSON.parse(line);
      if (typeof id !== 'string' || typeof thread_name !== 'string') continue;
      const title = clean(thread_name).replace(/\s+/g, ' ');
      if (title) titles.set('codex:' + id, Array.from(title).slice(0, 120).join(''));
    } catch { /* 文件可能正在追加，下一次同步重读 */ }
  }
  return titles;
}

function refreshCodexTitles(db: DatabaseSync, home: string) {
  const titles = readCodexTitles(home);
  if (!titles.size) return;
  const update = db.prepare('UPDATE sessions SET title=? WHERE id=? AND count>0 AND title<>?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [id, title] of titles) update.run(title, id, title);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** 按完整会话 ID 直接读取本地单个会话（支持未入库或刚追加的新消息），不扫描全部内容 */
export async function readLocalSession(
  agent: Local,
  id: string,
  home = os.homedir(),
): Promise<{ session: Session; signature: string } | null> {
  const source = discover(agent, home).get(id);
  if (!source) return null;
  const session = await parseLocal(agent, id, source.file);
  if (agent === 'codex') {
    const title = readCodexTitles(home).get(id);
    if (title) session.title = title;
  }
  return { session, signature: source.signature };
}

export async function syncLocal(db: DatabaseSync, agent: Local, opts: SyncOptions, home = os.homedir()) {
  const r = report(agent);
  const writer = new Writer(db, agent);
  const sources = discover(agent, home);
  r.found = sources.size;
  for (const [id, { file, signature }] of sources) {
    opts.signal?.throwIfAborted();
    const previous = writer.known.get(id);
    if (!opts.force && previous?.signature === signature) {
      r.skipped++;
      continue;
    }
    try {
      const s = await parseLocal(agent, id, file);
      opts.signal?.throwIfAborted();
      if (opts.automatic && previous?.count && !s.messages.length) {
        throw new Error('文件暂时没有正文，保留已有索引');
      }
      writer.put(s, signature);
      if (s.messages.length) r.indexed++;
      else r.empty++;
    } catch (error) {
      if (error instanceof Error && error.message === '未找到 zstd 命令') throw error;
      failed(r, id + ' ' + (error instanceof Error ? error.message : '读取失败'));
    }
    const n = r.indexed + r.empty + r.failed;
    if (n % 250 === 0) opts.progress?.(agent + ' · 已解析 ' + n + '，失败 ' + r.failed);
  }
  opts.signal?.throwIfAborted();
  if (agent === 'codex') refreshCodexTitles(db, home);
  r.removed = writer.finish(new Set(sources.keys()), opts.prune && !r.failed);
  return r;
}

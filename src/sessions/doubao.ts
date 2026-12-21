import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { Writer } from './index.js';
import { addText, failed, report, type Session, type SyncOptions } from './model.js';

function invoke(args: string[], signal?: AbortSignal): Promise<string> {
  // macOS 上 Node 默认用 socket 连接子进程的 stdin，豆包只接受终端、管道或普通文件。
  const tmp = path.join(os.tmpdir(), 'flote-empty-' + randomUUID());
  const fd = fs.openSync(tmp, 'wx+', 0o600);
  try {
    fs.unlinkSync(tmp);
    return new Promise((resolve, reject) => {
      const child = spawn('doubao', args, { stdio: [fd, 'pipe', 'ignore'], timeout: 120_000, signal });
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) child.kill();
        else chunks.push(chunk);
      });
      child.on('error', reject);
      child.on('close', code => {
        if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
        else reject(new Error('豆包 CLI 导出失败'));
      });
    });
  } finally {
    fs.closeSync(fd);
  }
}

async function cli(args: string[], signal?: AbortSignal): Promise<string> {
  for (let n = 0; n < 3; n++) {
    signal?.throwIfAborted();
    try { return await invoke(args, signal); } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('未找到 doubao 命令');
      if (n < 2) await delay((n + 1) * 1000, undefined, { signal });
    }
  }
  throw new Error('豆包 CLI 调用失败，请检查 doubao auth status 和网络');
}

export function parseList(text: string) {
  const items = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^\s*(\d{10,24})(?:[ \t]+(.*))?$/);
    if (!match) throw new Error('无法识别豆包会话列表，未清理已有索引');
    items.set(match[1], match[2]?.trim() ?? '');
  }
  if (!items.size) throw new Error('豆包未返回会话，请检查登录状态');
  return [...items].map(([id, title]) => ({ id, title }));
}

export function parseExport(id: string, title: string, raw: string): Session {
  // CLI 的 ID 超出安全整数范围。导出只有问答对，保留时间与目录为空。
  const s: Session = { id: 'doubao:' + id, agent: 'doubao', workspace: null, title, messages: [] };
  let turns: unknown;
  try { turns = JSON.parse(raw); } catch { throw new Error('豆包导出不是 JSON'); }
  if (!Array.isArray(turns)) throw new Error('无法识别豆包导出格式');
  for (const pair of turns) {
    if (!pair || (typeof pair.query !== 'string' && typeof pair.response !== 'string')) {
      throw new Error('豆包导出缺少问答字段');
    }
    addText(s, 'user', pair.query, null);
    addText(s, 'assistant', pair.response, null);
  }
  return s;
}

export async function syncDoubao(db: DatabaseSync, opts: SyncOptions, run = cli) {
  const r = report('doubao');
  const writer = new Writer(db, r.agent);
  const entries = parseList(await run(['--list'], opts.signal));
  const ids = new Set(entries.map(e => 'doubao:' + e.id));
  r.found = entries.length;
  const moved = new Map<string, number>();
  let cursor = 0;
  let completed = 0;
  opts.progress?.('豆包工作 · 列表共 ' + r.found + ' 个会话');
  async function worker() {
    while (!opts.signal?.aborted && cursor < entries.length) {
      const n = cursor++;
      const { id, title } = entries[n];
      const key = 'doubao:' + id;
      const sig = createHash('sha256').update(title).digest('hex');
      // 豆包列表没有更新时间。自动检查只重读顶部两条、向前移动、新增或改名的会话。
      const previous = writer.known.get(key);
      const refresh = opts.automatic
        ? n < 2 || (previous && previous.position > n) || (n < 10 && previous?.count === 0)
        : n < 10;
      if (!opts.force && !refresh && previous?.signature === sig) {
        if (previous.position !== n) moved.set(key, n);
        r.skipped++;
      } else {
        try {
          const session = parseExport(id, title, await run(['--export', id], opts.signal));
          opts.signal?.throwIfAborted();
          if (opts.automatic && previous?.count && !session.messages.length) {
            throw new Error('导出暂时为空，保留已有索引');
          }
          writer.put(session, sig, n);
          if (session.messages.length) r.indexed++;
          else r.empty++;
        } catch (error) {
          failed(r, key + ' ' + (error instanceof Error ? error.message : '读取失败'));
        }
      }
      if (++completed % 25 === 0 || completed === entries.length) {
        opts.progress?.('豆包工作 · ' + completed + '/' + r.found + '，失败 ' + r.failed);
      }
    }
  }
  // 不落原始导出文件，限制同时运行的客户端数量。
  await Promise.all([worker(), worker(), worker()]);
  opts.signal?.throwIfAborted();
  if (moved.size) {
    const update = db.prepare('UPDATE sessions SET position=? WHERE id=?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [id, n] of moved) update.run(n, id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  r.removed = writer.finish(ids, opts.prune && !r.failed);
  return r;
}

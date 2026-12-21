import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { globalHome } from '../store.js';
import { titleOf, type Agent, type Session } from './model.js';

export function indexPath(): string {
  return path.join(globalHome(), 'sessions', 'index.sqlite');
}

const SCHEMA = `
  BEGIN IMMEDIATE;
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, agent TEXT NOT NULL, workspace TEXT, title TEXT NOT NULL,
    updated INTEGER, count INTEGER NOT NULL, signature TEXT NOT NULL, position INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_agent ON sessions(agent);
  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, role TEXT NOT NULL, time INTEGER, body TEXT NOT NULL,
    UNIQUE(session, seq)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(
    body, content='messages', content_rowid='rowid', tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS messages_insert AFTER INSERT ON messages BEGIN
    INSERT INTO words(rowid,body) VALUES(new.rowid,new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS messages_delete AFTER DELETE ON messages BEGIN
    INSERT INTO words(words,rowid,body) VALUES('delete',old.rowid,old.body);
  END;
  CREATE TABLE IF NOT EXISTS last_sync (agent TEXT PRIMARY KEY, time INTEGER NOT NULL);
  PRAGMA user_version=1;
  COMMIT;
`;

// 查询连接只读，只有同步时才以可写模式打开。
export function openIndex(writable = false): DatabaseSync {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) throw new Error('会话检索需要带 node:sqlite 的 Node.js，请使用 Node 22.22 或更新版本');
  const file = indexPath();
  if (writable) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(file), 0o700);
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.chmodSync(file, 0o600);
  } else if (!fs.existsSync(file)) {
    throw new Error('尚无历史索引，请先运行 flote sessions sync');
  }
  const db = new sqlite.DatabaseSync(file, { readOnly: !writable });
  try {
    db.exec('PRAGMA busy_timeout=8000; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;');
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    // WAL 在写入进程退出后还可能要求读者创建 -shm/-wal。Agent 的沙箱通常只读。
    if (writable && (version === 0 || version === 1)) db.exec('PRAGMA journal_mode=DELETE;');
    if (writable && !version) {
      db.exec(SCHEMA);
    } else if (version !== 1) {
      throw new Error('会话索引版本不兼容');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// 独立的 SQLite 文件锁由 OS 在进程退出时释放，不持有搜索库的写锁。
export function acquireLock(name: Agent | 'watch'): DatabaseSync | null {
  const file = path.join(path.dirname(indexPath()), name + '.lock');
  const sqlite = process.getBuiltinModule('node:sqlite');
  const lock = new sqlite.DatabaseSync(file);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) return null;
    throw error;
  }
}

export class Writer {
  private readonly remove;
  private readonly session;
  private readonly message;
  private readonly existing;
  private readonly update;
  readonly known = new Map<string, { signature: string; position: number; count: number }>();

  constructor(private readonly db: DatabaseSync, private readonly agent: Agent) {
    for (const row of db.prepare('SELECT id,signature,position,count FROM sessions WHERE agent=?').all(agent)) {
      this.known.set(String(row.id), {
        signature: String(row.signature), position: Number(row.position), count: Number(row.count),
      });
    }
    this.existing = db.prepare('SELECT role,time,body FROM messages WHERE session=? ORDER BY seq');
    this.update = db.prepare('UPDATE sessions SET workspace=?, title=?, updated=?, count=?, signature=?, position=? WHERE id=?');
    this.remove = db.prepare('DELETE FROM sessions WHERE id=?');
    this.session = db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)');
    this.message = db.prepare('INSERT INTO messages(session,seq,role,time,body) VALUES(?,?,?,?,?)');
  }

  // 对话替换和 FTS 更新同一事务提交，单条损坏或中断不覆盖上一次成功的索引。
  put(s: Session, signature: string, position = 0): void {
    const updated = s.messages.at(-1)?.time ?? null;
    const title = titleOf(s);
    // 追加记录和工具事件很频繁。正文前缀未变时，FTS 只需索引新增的消息。
    const previous = this.known.get(s.id);
    const append = previous && s.messages.length >= previous.count &&
      this.existing.all(s.id).every((row, i) => {
        const m = s.messages[i];
        return m && row.role === m.role && row.time === m.time && row.body === m.body;
      });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (append) {
        this.update.run(s.workspace, title, updated, s.messages.length, signature, position, s.id);
      } else {
        this.remove.run(s.id);
        this.session.run(s.id, s.agent, s.workspace, title, updated, s.messages.length, signature, position);
      }
      for (let i = append ? previous.count : 0; i < s.messages.length; i++) {
        const m = s.messages[i];
        this.message.run(s.id, i + 1, m.role, m.time, m.body);
      }
      this.db.exec('COMMIT');
      this.known.set(s.id, { signature, position, count: s.messages.length });
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finish(ids: Set<string>, prune = false): number {
    let removed = 0;
    if (prune && ids.size) {
      for (const id of this.known.keys()) {
        if (!ids.has(id)) removed += Number(this.remove.run(id).changes);
      }
    }
    this.db.prepare('INSERT OR REPLACE INTO last_sync VALUES(?,?)').run(this.agent, Date.now());
    return removed;
  }
}

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { AGENTS, type Agent, type Role } from './model.js';

export interface Filters {
  agent?: Agent;
  workspace?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface Summary {
  id: string;
  agent: Agent;
  title: string;
  workspace: string | null;
  updated: number | null;
  count: number;
}

// 豆包列表中存在有标题但导出为 [] 的历史。保留标题检索，排除本地空壳和子代理。
const VISIBLE = "(count > 0 OR (agent='doubao' AND title<>''))";

export interface Hit extends Summary {
  seq: number | null;
  role: Role | 'title';
  excerpt: string;
  matches: number;
}

export interface ReadOptions {
  limit?: number;
  offset?: number;
  around?: number;
}

interface Row {
  seq: number;
  time: number | null;
  role: Role;
  body: string;
}

function day(value: string, next: boolean) {
  const date = new Date(value + 'T00:00:00');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) ||
      date.getDate() !== Number(value.slice(-2))) throw new Error('请输入有效日期 YYYY-MM-DD');
  if (next) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function page({ limit = 10, offset = 0 }: ReadOptions) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit 应为 1 到 100 的整数');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset 应为非负整数');
  return [limit, offset];
}

function scope(f: Filters) {
  const conditions = [VISIBLE];
  const params: SQLInputValue[] = [];
  if (f.agent) {
    conditions.push('agent = ?');
    params.push(f.agent);
  }
  if (f.workspace) {
    conditions.push('instr(lower(workspace), lower(?)) > 0');
    params.push(f.workspace === '.' ? process.cwd() : f.workspace);
  }
  if (f.since) {
    conditions.push('updated >= ?');
    params.push(day(f.since, false));
  }
  if (f.until) {
    conditions.push('updated < ?');
    params.push(day(f.until, true));
  }
  if (f.since && f.until && f.since > f.until) throw new Error('起始日期晚于结束日期');
  return { sql: 'SELECT * FROM sessions WHERE ' + conditions.join(' AND '), params };
}

export function recent(db: DatabaseSync, filters: Filters): Summary[] {
  const { sql, params } = scope(filters);
  return db.prepare(`
    SELECT id,agent,title,workspace,updated,count FROM (${sql})
    ORDER BY updated DESC, position, id LIMIT ? OFFSET ?
  `).all(...params, ...page(filters)) as unknown as Summary[];
}

function snippet(body: string, terms: string[]): string {
  const text = body.replace(/\s+/g, ' ');
  const folded = text.toLowerCase();
  const indexes = terms.map(t => folded.indexOf(t)).filter(i => i >= 0);
  const anchor = indexes.length ? Math.min(...indexes) : 0;
  const start = Math.max(0, anchor - 65);
  return (start ? '…' : '') + text.slice(start, start + 220) + (text.length > start + 220 ? '…' : '');
}

export function search(db: DatabaseSync, query: string, filters: Filters & { role?: Role }): Hit[] {
  const terms = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))];
  if (!terms.length || terms.length > 8 || query.length > 512 || query.includes('\0')) {
    throw new Error('请输入 1 到 8 个关键词，总长不超过 512 字符');
  }
  const { sql, params } = scope(filters);
  const hits = terms.map((term, i) => {
    // FTS5 trigram 无法命中一两个字的中文词，短词用字面子串匹配。
    const full = Array.from(term).length >= 3;
    params.push(full ? '"' + term.replaceAll('"', '""') + '"' : term);
    if (filters.role) params.push(filters.role);
    else params.push(term);
    return `
      SELECT m.session AS id, m.seq, ${i} AS term
      FROM messages m ${full ? 'JOIN words ON words.rowid=m.rowid' : ''}
      JOIN scope s ON s.id=m.session
      WHERE ${full ? 'words MATCH ?' : 'instr(lower(m.body),?) > 0'}
      ${filters.role ? 'AND m.role=?' : `
        UNION ALL SELECT id,0,${i} FROM scope WHERE instr(lower(title),?) > 0
      `}`;
  });
  // 关键词可以分散在同一会话的不同轮。单条消息命中更多词优先，每个会话只展示一次。
  // 各来源分别排名再交错展示，避免缺少时间的豆包记录被排到所有结果末尾。
  const result = db.prepare(`
    WITH scope AS (${sql}), hits AS (${hits.join(' UNION ALL ')}),
    qualified AS (
      SELECT id, count(DISTINCT nullif(seq,0)) AS matches FROM hits
      GROUP BY id HAVING count(DISTINCT term)=?
    ), best AS (
      SELECT id, seq, count(*) AS score,
        row_number() OVER (PARTITION BY id ORDER BY count(*) DESC, seq DESC) AS choice
      FROM hits GROUP BY id,seq
    ), ranked AS (
      SELECT s.id, s.agent, s.title, s.workspace, s.updated, s.count, b.seq, b.score, q.matches,
        row_number() OVER (PARTITION BY s.agent ORDER BY b.score DESC,s.updated DESC,s.position,s.id) AS rank
      FROM scope s JOIN qualified q ON q.id=s.id JOIN best b ON b.id=s.id AND b.choice=1
    )
    SELECT r.id, r.agent, r.title, r.workspace, r.updated, r.count, r.matches,
      m.seq, coalesce(m.role,'title') AS role, coalesce(m.body,r.title) AS body
    FROM ranked r LEFT JOIN messages m ON r.id=m.session AND m.seq=r.seq
    ORDER BY r.score DESC, r.rank, r.updated DESC, r.id LIMIT ? OFFSET ?
  `).all(...params, terms.length, ...page(filters)) as unknown as (Omit<Hit, 'excerpt'> & { body: string })[];
  return result.map(({ body, ...row }) => ({ ...row, excerpt: snippet(body, terms) }));
}

export function show(db: DatabaseSync, id: string, options: ReadOptions) {
  const summary = db.prepare('SELECT id,agent,title,workspace,updated,count FROM sessions WHERE id=? AND ' + VISIBLE)
    .get(id) as unknown as Summary | undefined;
  if (!summary) throw new Error('没有该会话，请使用搜索结果中的完整 ID，例如 dsh:…');
  let [limit, offset] = page(options);
  const anchor = options.around;
  if (anchor !== undefined) {
    if (!Number.isSafeInteger(anchor) || anchor < 1 || anchor > summary.count) {
      throw new Error('around 超出会话的消息范围');
    }
    offset = Math.max(0, Math.min(anchor - 1 - Math.floor(limit / 2), summary.count - limit));
  }
  const messages = db.prepare('SELECT seq,role,time,body FROM messages WHERE session=? AND seq>? ORDER BY seq LIMIT ?')
    .all(id, offset, limit) as unknown as Row[];
  return { ...summary, titleOnly: summary.count === 0, messages };
}

export function status(db: DatabaseSync) {
  const counts = db.prepare(`
    SELECT count(*) AS sessions, count(*) FILTER (WHERE count=0) AS titleOnly, coalesce(sum(count),0) AS messages,
           count(DISTINCT workspace) AS workspaces, (SELECT time FROM last_sync WHERE agent=?) AS synced
    FROM sessions WHERE agent=? AND ${VISIBLE}
  `);
  return AGENTS.map(agent => ({ agent, ...counts.get(agent, agent) })) as {
    agent: Agent; sessions: number; titleOnly: number; messages: number; workspaces: number; synced: number | null;
  }[];
}

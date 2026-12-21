import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp.js';
import { buildInjectContext } from '../src/inject.js';
import { openIndex, indexPath, Writer } from '../src/sessions/index.js';
import { parseList, parseExport, syncDoubao } from '../src/sessions/doubao.js';
import { syncLocal } from '../src/sessions/local.js';
import { clean, type Session } from '../src/sessions/model.js';
import { recent, search, show, status } from '../src/sessions/query.js';

let home: string;
let db: ReturnType<typeof openIndex>;
const uuid = '12345678-1234-1234-a123-123456789012';
const time = '2026-09-02T12:00:00';
const sid = 'codex:' + uuid;
const meta = { type: 'session_meta', payload: { id: uuid, cwd: '/work/alpha' } };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-history-'));
  vi.stubEnv('FLOTE_HOME', path.join(home, '.flote'));
  db = openIndex(true);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function write(file: string, rows: unknown[]) {
  const name = path.join(home, file);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  const data = rows.map(row => Buffer.from(JSON.stringify(row) + '\n'));
  // DSH 的实际文件含多个独立 Zstd 帧。
  fs.writeFileSync(name, Buffer.concat(file.endsWith('.jsonl') ? data : data.map(x => zstdCompressSync(x))));
  return name;
}

function completed(type: string, text: string, id: string, phase?: string) {
  return {
    type: 'event_msg', timestamp: time, payload: {
      type: 'item_completed', item: { type, id, phase, content: [
        { type: type === 'UserMessage' ? 'text' : 'Text', text },
        { type: 'reasoning', text: '推理片段' },
      ] },
    },
  };
}

describe('本地来源', () => {
  it('Codex 只收用户输入和最终回答，过滤上下文、工具、重复事件与子代理', async () => {
    const child = uuid.replace('1234', '4321');
    write('.codex/sessions/2026/12/16/rollout-' + child + '.jsonl', [
      { type: 'session_meta', payload: { id: child, parent_thread_id: uuid } },
      completed('UserMessage', '子代理内容', 'a'),
    ]);
    write('.codex/archived_sessions/rollout-' + uuid + '.jsonl.zst', [
      meta,
      { type: 'response_item', payload: { type: 'message', role: 'user', content: '重复上下文' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '重复上下文' } },
      completed('UserMessage', '# AGENTS.md instructions for /work', '0'),
      completed('UserMessage', '怎么查 BFMP', '1'),
      completed('UserMessage', '怎么查 BFMP', '1'),
      completed('AgentMessage', '进度', '2', 'commentary'),
      completed('CommandExecution', '命令结果', '3'),
      completed('AgentMessage', '最终答复', '4', 'final_answer'),
    ]);
    expect(await syncLocal(db, 'codex', {}, home)).toMatchObject({ found: 2, indexed: 1, empty: 1, failed: 0 });
    const s = show(db, sid, {});
    expect(s.workspace).toBe('/work/alpha');
    expect(s.messages.map(m => m.body)).toEqual(['怎么查 BFMP', '最终答复']);
    expect(recent(db, {})).toHaveLength(1);
  });

  it('旧版 Codex event_msg 及 response_item 只选一份，缺时间时不虚构时间', async () => {
    const file = '.codex/sessions/rollout-' + uuid + '.jsonl';
    const raw = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{type: 'input_text', text: '原始输入'}] } };
    write(file, [meta, raw]);
    await syncLocal(db, 'codex', {}, home);
    expect(show(db, sid, {})).toMatchObject({ count: 1, updated: null, title: '原始输入' });
    write(file, [meta, raw, { type: 'event_msg', payload: { type: 'user_message', message: '旧版用户输入' } }]);
    await syncLocal(db, 'codex', {}, home);
    expect(show(db, sid, {})).toMatchObject({ count: 1, title: '旧版用户输入' });
  });

  it('Codex 重命名独立于正文同步，忽略索引中的残缺行', async () => {
    write('.codex/sessions/rollout-' + uuid + '.jsonl', [meta, completed('UserMessage', '一个问题', 'a')]);
    await syncLocal(db, 'codex', {}, home);
    const names = write('.codex/session_index.jsonl', [
      { id: uuid, thread_name: '旧名字' }, { id: uuid, thread_name: '记忆中心' },
    ]);
    fs.appendFileSync(names, '{');
    expect((await syncLocal(db, 'codex', {}, home)).skipped).toBe(1);
    expect(search(db, '记忆中心', {})[0]).toMatchObject({ id: sid, role: 'title' });
    expect(search(db, '旧名字', {})).toHaveLength(0);
  });

  it('DSH 优先同会话高版本，识别输入来源，只读 text 部分，忽略嵌套委托', async () => {
    const head = { type: 'session', id: uuid, cwd: '/work/beta' };
    const prefix = '.dsh/sessions/--work-beta--/' + uuid + '/session';
    const event = (text: string, kind = 'user') => ({
      type: 'user/message', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] },
    });
    write(prefix + '.v3.jsonl.zstd', [head, event('旧版本')]);
    write(prefix + '.v4.jsonl.zstd', [
      head, event('无关指令', 'agent-instructions'), event('记忆', 'plugin:openviking-memory'), event('前端优化'),
      { type: 'session/title', data: { title: '示例主题' } },
      { type: 'assistant/message', time: 1234567890000, data: { message: {
        source: { kind: 'model' }, role: 'assistant', content: [
          { type: 'reasoning', text: '草稿' }, { type: 'text', text: '完成' }, { type: 'tool-call', text: '工具' },
        ],
      } } },
    ]);
    write('.dsh/sessions/--work-beta--/child/session.jsonl.zstd', [
      { ...head, id: 'child', delegationDepth: 1 }, event('子代理'),
    ]);
    expect(await syncLocal(db, 'dsh', {}, home)).toMatchObject({ indexed: 1, empty: 1 });
    const s = show(db, 'dsh:' + uuid, {});
    expect(s.title).toBe('示例主题');
    expect(s.updated).toBe(1234567890000);
    expect(s.messages.map(m => m.body)).toEqual(['前端优化', '完成']);
  });

  it('索引增量替换，损坏的文件不覆盖已有内容，清理仅作用于索引', async () => {
    const file = '.codex/sessions/rollout-' + uuid + '.jsonl';
    const name = write(file, [meta, completed('UserMessage', 'old-text', '1')]);
    await syncLocal(db, 'codex', {}, home);
    expect((await syncLocal(db, 'codex', {}, home)).skipped).toBe(1);
    fs.writeFileSync(name, 'broken');
    expect((await syncLocal(db, 'codex', { prune: true }, home)).failed).toBe(1);
    expect(search(db, 'old-text', {})).toHaveLength(1);
    write(file, [meta, completed('UserMessage', 'new-text', '1')]);
    await syncLocal(db, 'codex', { force: true }, home);
    expect(search(db, 'old-text', {})).toHaveLength(0);
    expect(search(db, 'new-text', {})).toHaveLength(1);
    fs.unlinkSync(name);
    const next = uuid.replace('1234', '1111');
    write(file.replace(uuid, next), [{ ...meta, payload: { ...meta.payload, id: next } }]);
    expect((await syncLocal(db, 'codex', { prune: true }, home)).removed).toBe(1);
    expect(search(db, 'new-text', {})).toHaveLength(0);
  });
});

describe('豆包工作 CLI', () => {
  it('保留 17 位字符串 ID，过滤空问答，拒绝异常列表和格式变更', () => {
    const id = '38454096436980227';
    expect(parseList(id + '  工作 记录\n' + id + '  工作 记录\n')).toEqual([{ id, title: '工作 记录' }]);
    expect(() => parseList('尚未登录')).toThrow();
    expect(() => parseList(id + ';command')).toThrow();
    const s = parseExport(id, '标题', '[{"query":"","response":""},{"query":"你好","response":"回答"}]');
    expect(s.messages).toEqual([{ role: 'user', body: '你好', time: null }, { role: 'assistant', body: '回答', time: null }]);
    expect(() => parseExport(id, '标题', '[{"extra":"xxx"}]')).toThrow();
    expect(() => parseExport(id, '标题', 'invalid')).toThrow();
  });

  it('按列表顺序同步，增量重查前 10 条，保留仅标题，单个失败不影响其他会话', async () => {
    const ids = Array.from({length: 13}, (_, i) => '3845409643698' + (1000 + i));
    const run = async (args: string[]) => {
      if (args[0] === '--list') return ids.map((id,i) => id + '  主题' + i).join('\n');
      if (args[1] === ids[1]) return '[]';
      if (args[1] === ids[2]) throw new Error('读取失败');
      return '[{"query":"Hello","response":"Hi"}]';
    };
    expect(await syncDoubao(db, {}, run)).toMatchObject({ found: 13, indexed: 11, empty: 1, failed: 1 });
    expect(await syncDoubao(db, {}, run)).toMatchObject({ skipped: 3, failed: 1 });
    expect(status(db).find(s => s.agent === 'doubao')).toMatchObject({ sessions: 12, titleOnly: 1, workspaces: 0 });
    const s = search(db, '主题1', { limit: 1 })[0];
    expect(s).toMatchObject({ role: 'title', workspace: null, updated: null, count: 0 });
    expect(show(db, s.id, {})).toMatchObject({ titleOnly: true, messages: [] });
    expect(search(db, '主题', { since: '2025-01-01' })).toEqual([]);
    expect(search(db, '主题', { workspace: 'work' })).toEqual([]);
  });
});

function seed(agent: Session['agent'], id: string, workspace: string | null) {
  const w = new Writer(db, agent);
  const ts = agent === 'doubao' ? null : new Date(time).getTime();
  w.put({
    id: agent + ':' + id, agent, workspace, title: '讨论记录', messages: [
      { role: 'user', body: '缓存 hello "quoted" 42% _ test', time: ts },
      { role: 'assistant', body: 'SSR checkout-form 优化', time: ts },
      { role: 'user', body: '我想继续', time: ts },
    ],
  }, 'sig');
}

describe('统一搜索', () => {
  beforeEach(() => {
    seed('codex', uuid, '/work/a');
    seed('dsh', uuid, '/work/b');
    seed('doubao', '38454096436980227', null);
  });

  it('跨来源、目录、轮次或同名 ID，支持短词和字面符号、大小写、日期与角色', () => {
    expect(search(db, '缓存 ssr', {}).map(s => s.agent).sort()).toEqual(['codex','doubao','dsh']);
    expect(search(db, '存', { workspace: '/WORK/A' })[0].id).toBe(sid);
    expect(search(db, 'checkout-form', { agent: 'dsh', role: 'user' })).toEqual([]);
    expect(search(db, 'CHECKOUT-Form', { agent: 'dsh', role: 'assistant' })[0].seq).toBe(2);
    expect(search(db, '42% _ "quoted"', {})).toHaveLength(3);
    expect(search(db, 'SSR', { since: '2026-09-02', until: '2026-09-02' })).toHaveLength(2);
    expect(search(db, 'SSR', { until: '2026-09-01' })).toEqual([]);
    expect(() => search(db, 'x', { until: '2026-02-30' })).toThrow();
    expect(() => search(db, ' ', {})).toThrow();
    expect(() => recent(db, { limit: 200 })).toThrow();
    expect(() => show(db, sid, { around: 12 })).toThrow();
    expect(show(db, sid, { around: 2, limit: 1 }).messages.map(m => m.seq)).toEqual([2]);
    expect(show(db, sid, { offset: 1, limit: 2 }).messages.map(m => m.seq)).toEqual([2,3]);
  });

  it('仅允许当前用户访问索引，日常注入只给检索提示，不包含会话正文', () => {
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('delete');
    expect(fs.statSync(indexPath()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(indexPath())).mode & 0o777).toBe(0o700);
    const body = buildInjectContext([]);
    expect(body).toContain('search_sessions');
    expect(body).not.toContain('checkout-form');
    expect(clean('Authorization: Bearer marker\naccess_token=marker\n13912345678\n<think>marker</think>')).not.toMatch(/marker|13912345678/);
    expect(clean('-----BEGIN RSA PRIVATE KEY-----\nmarker\n-----END RSA PRIVATE KEY-----')).toBe('[私钥]');
  });

  it('MCP 只开放只读历史工具，能从命中结果回到上下文', async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'test', version: '1' });
    const [a,b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const tools = (await client.listTools()).tools.map(t => t.name);
      expect(tools).toEqual(expect.arrayContaining(['list_memories','search_sessions','recent_sessions','get_session','session_status']));
      expect(tools).not.toContain('sync_sessions');
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client.callTool({name, arguments: args});
        expect(r.isError).toBeFalsy();
        return JSON.parse((r.content as {text: string}[])[0].text);
      };
      const hits = await call('search_sessions', { query: 'SSR' });
      expect(hits).toHaveLength(3);
      const first = await call('get_session', { id: hits[0].id, around: hits[0].seq, limit: 1 });
      expect(first.messages[0].body).toContain('SSR');
      expect(await call('recent_sessions', {agent:'doubao'})).toHaveLength(1);
      expect(await call('session_status', {})).toHaveLength(3);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

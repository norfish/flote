import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  composeHandoffBody,
  createHandoff,
  findHandoff,
  listHandoffs,
  normalizeSessionId,
  parseHandoffRef,
  pickupHandoff,
  removeHandoff,
  selectSessionMessages,
  updateHandoff,
} from '../src/handoff.js';
import { buildInjectContext } from '../src/inject.js';
import { cmdSetup } from '../src/commands/setup.js';
import { createMcpServer } from '../src/mcp.js';
import { openIndex, Writer } from '../src/sessions/index.js';

let tmpRoot: string;
let homeDir: string;
let floteHome: string;
let projectDir: string;
const origCwd = process.cwd();

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flote-handoff-'));
  homeDir = path.join(tmpRoot, 'user-home');
  floteHome = path.join(tmpRoot, 'flote-home');
  projectDir = path.join(tmpRoot, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  process.chdir(projectDir);
  vi.stubEnv('FLOTE_HOME', floteHome);
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
});

afterEach(() => {
  process.chdir(origCwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('parseHandoffRef & normalizeSessionId', () => {
  it('正确解析各 Agent 链接、文件路径、URI 与快捷引用', () => {
    const uuid = '00000000-0000-4000-8000-000000000001';
    expect(parseHandoffRef('')).toEqual({ kind: 'latest-handoff' });
    expect(parseHandoffRef('latest')).toEqual({ kind: 'latest-handoff' });
    expect(parseHandoffRef('latest:codex')).toEqual({ kind: 'latest-session', agent: 'codex' });
    expect(parseHandoffRef('latest:dsh')).toEqual({ kind: 'latest-session', agent: 'dsh' });
    expect(parseHandoffRef('flote://handoff/ho-20261218-a1b2')).toEqual({
      kind: 'handoff',
      id: 'ho-20261218-a1b2',
    });
    expect(parseHandoffRef('mote://handoff/ho-20261218-a1b2')).toEqual({
      kind: 'handoff',
      id: 'ho-20261218-a1b2',
    });
    expect(parseHandoffRef(`\`codex://threads/${uuid}?foo=1\``)).toEqual({
      kind: 'session',
      agent: 'codex',
      id: `codex:${uuid}`,
    });
    expect(parseHandoffRef(`dsh://sessions/session-${uuid}`)).toEqual({
      kind: 'session',
      agent: 'dsh',
      id: `dsh:session-${uuid}`,
    });
    expect(parseHandoffRef(`session-${uuid}`)).toEqual({
      kind: 'session',
      agent: 'dsh',
      id: `dsh:session-${uuid}`,
    });
    expect(parseHandoffRef('doubao:chat_999')).toEqual({
      kind: 'session',
      agent: 'doubao',
      id: 'doubao:chat_999',
    });
    expect(
      parseHandoffRef(`/Users/x/.codex/sessions/2026/12/16/rollout-2026-12-16-${uuid}.jsonl`),
    ).toEqual({ kind: 'session', agent: 'codex', id: `codex:${uuid}` });
    expect(
      parseHandoffRef(`/Users/x/.dsh/sessions/--ws--/session-${uuid}/session.v3.jsonl.zst`),
    ).toEqual({ kind: 'session', agent: 'dsh', id: `dsh:session-${uuid}` });
    expect(parseHandoffRef(uuid)).toEqual({ kind: 'uuid', uuid });
    expect(normalizeSessionId(`codex://threads/${uuid}`)).toBe(`codex:${uuid}`);
  });
});

describe('Handoff CRUD 与生命周期', () => {
  it('创建、查询、前缀匹配、更新追加、归档与删除完整可用，且自动脱敏', () => {
    const uuid = '00000000-0000-4000-8000-000000000001';
    const created = createHandoff({
      title: '首屏性能优化接力',
      fromAgent: 'dsh',
      toAgent: 'codex',
      goal: '把 HTML 体积压到 150KB 以下',
      progress: '已完成依赖分析',
      decisions: ['保留 SSR 架构'],
      ruledOut: ['整页改 CSR 会导致秒开劣化'],
      files: ['/Users/x/app/home/index.tsx'],
      nextSteps: ['拆分非首屏模块', '跑压测验证'],
      sourceSessions: [`codex://threads/${uuid}`],
      tags: ['perf', 'ssr'],
      body: '注意不要带入明文 sk-1234567890abcdef 和手机号 13800138000',
    });

    expect(created.id).toMatch(/^ho-\d{8}-[a-f0-9]{4}$/);
    expect(created.status).toBe('open');
    expect(created.sourceSessions).toEqual([`codex:${uuid}`]);
    expect(created.body).toContain('## 目标');
    expect(created.body).toContain('## 下一步');
    expect(created.body).not.toContain('sk-1234567890abcdef');
    expect(created.body).not.toContain('13800138000');

    // 支持完整 ID、URI 和末尾 4 位短码查找
    const shortCode = created.id.slice(-4);
    expect(findHandoff(created.id)?.id).toBe(created.id);
    expect(findHandoff(`flote://handoff/${created.id}`)?.id).toBe(created.id);
    expect(findHandoff(`mote://handoff/${created.id}`)?.id).toBe(created.id);
    expect(findHandoff(shortCode)?.id).toBe(created.id);

    // 列表筛选
    expect(listHandoffs({ status: 'open', agent: 'codex', tag: 'perf' })).toHaveLength(1);
    expect(listHandoffs({ status: 'open', session: `codex://threads/${uuid}` })).toHaveLength(1);

    // 追加进展与关联会话
    const updated = updateHandoff(created.id, {
      append: '已在 Codex 完成路由懒加载改造',
      addSessions: ['session-11111111-2222-3333-4444-555555555555'],
      status: 'done',
    });
    expect(updated.status).toBe('done');
    expect(updated.body).toContain('续接进展');
    expect(updated.sourceSessions).toEqual([
      `codex:${uuid}`,
      'dsh:session-11111111-2222-3333-4444-555555555555',
    ]);

    expect(listHandoffs({ status: 'open' })).toHaveLength(0);
    expect(listHandoffs({ status: 'done' })).toHaveLength(1);

    // 删除
    expect(removeHandoff(created.id)?.id).toBe(created.id);
    expect(findHandoff(created.id)).toBeNull();
  });

  it('composeHandoffBody 对纯 body 与结构化字段均能输出整洁正文', () => {
    expect(composeHandoffBody({ body: '直接写一段 Markdown' })).toBe('直接写一段 Markdown');
    expect(() => createHandoff({ title: '空正文测试' })).toThrow(/正文不能为空/);
  });
});

describe('selectSessionMessages 预算裁剪', () => {
  it('超过 8 条消息时保留开场 2 条和末尾 6 条并标注省略范围，同时遵守字符预算', () => {
    const msgs = Array.from({ length: 12 }, (_, i) => ({
      seq: i + 1,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      time: 1700000000000 + i * 1000,
      body: `消息 ${i + 1}：` + '内容'.repeat(300),
    }));
    const { selected, omittedRange } = selectSessionMessages(msgs, 12, 'codex:test', 2500);
    expect(selected.map((m) => m.seq)).toEqual([1, 2, 7, 8, 9, 10, 11, 12]);
    expect(omittedRange).toEqual({ from: 3, to: 6, count: 4 });
    // 最后一条权重最高，保留字数应多于中间普通消息
    expect(selected[selected.length - 1].body.length).toBeGreaterThan(selected[2].body.length);
  });
});

describe('pickupHandoff：Push 与 Pull 双模式', () => {
  it('支持直接从本地尚未同步进 SQLite 的 Codex 原始文件实时接力', async () => {
    const uuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const codexDir = path.join(homeDir, '.codex', 'sessions', '2026', '12', '18');
    fs.mkdirSync(codexDir, { recursive: true });
    const rolloutPath = path.join(codexDir, `rollout-2026-12-18T10-00-00-${uuid}.jsonl`);
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: uuid, cwd: '/Users/demo/repo', timestamp: '2026-12-18T02:00:00Z' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-18T02:00:01Z',
        payload: { type: 'user_message', message: '帮我排查 Mote Handoff 方案' },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-18T02:00:10Z',
        payload: { type: 'agent_message', message: '建议支持 Push 主动交棒和 Pull 甩链接直连。' },
      }),
    ];
    fs.writeFileSync(rolloutPath, `${lines.join('\n')}\n`, 'utf8');

    // 注意此时 index.sqlite 根本还不存在，应该直接读盘并完成接力
    const res = await pickupHandoff(`codex://threads/${uuid}`, { home: homeDir });
    expect(res.kind).toBe('session');
    if (res.kind !== 'session') return;
    expect(res.refreshedFromDisk).toBe(true);
    expect(res.session.id).toBe(`codex:${uuid}`);
    expect(res.session.workspace).toBe('/Users/demo/repo');
    expect(res.selectedMessages).toHaveLength(2);
    expect(res.prompt).toContain('帮我排查 Mote Handoff 方案');
    expect(res.prompt).toContain('Push 主动交棒');
  });

  it('Pull 会话时如已有正式关联接力棒，一并优先展示；并支持 latest:codex 与裸 UUID', async () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    const db = openIndex(true);
    try {
      const writer = new Writer(db, 'codex');
      writer.put(
        {
          id: `codex:${uuid}`,
          agent: 'codex',
          workspace: '/Users/demo/app',
          title: '索引里的历史会话',
          messages: [
            { role: 'user', body: '初始需求', time: 1734500000000 },
            { role: 'assistant', body: '最终方案结论', time: 1734500010000 },
          ],
        },
        'sig-1',
      );
      writer.finish(new Set([`codex:${uuid}`]), false);
    } finally {
      db.close();
    }

    const ho = createHandoff({
      title: '已整理的正式接力棒',
      goal: '继续实现模块 B',
      sourceSessions: [`codex://threads/${uuid}`],
    });

    const byUuid = await pickupHandoff(uuid, { home: homeDir });
    expect(byUuid.kind).toBe('session');
    if (byUuid.kind !== 'session') return;
    expect(byUuid.linkedHandoffs.map((h) => h.id)).toEqual([ho.id]);
    expect(byUuid.prompt).toContain('已关联的正式接力棒');
    expect(byUuid.prompt).toContain('继续实现模块 B');

    const byLatestAgent = await pickupHandoff('latest:codex', { home: homeDir });
    expect(byLatestAgent.kind).toBe('session');

    const byLatestHandoff = await pickupHandoff('latest');
    expect(byLatestHandoff.kind).toBe('handoff');
    if (byLatestHandoff.kind === 'handoff') {
      expect(byLatestHandoff.handoff.id).toBe(ho.id);
    }
  });
});

describe('inject 与 setup dsh/codex 一致性', () => {
  it('buildInjectContext 自动提示进行中的接力棒，并忽略已完成的接力棒', () => {
    const openHo = createHandoff({ title: '活跃任务 A', toAgent: 'codex', goal: '推进 A' });
    const doneHo = createHandoff({ title: '已完成任务 B', goal: '推进 B', status: 'done' });
    const out = buildInjectContext([]);
    expect(out).toContain('跨会话/跨 Agent 接力');
    expect(out).toContain(openHo.id);
    expect(out).toContain('活跃任务 A');
    expect(out).not.toContain(doneHo.id);
  });

  it('setup dsh 幂等更新 ~/.dsh/AGENTS.md（保留已有规则）并安装共享 flote-handoff skill', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const dshAgents = path.join(homeDir, '.dsh', 'AGENTS.md');
    fs.mkdirSync(path.dirname(dshAgents), { recursive: true });
    fs.writeFileSync(dshAgents, '# 全局个人规则\n\n- 优先使用 ego-lite\n', 'utf8');

    cmdSetup('dsh');
    const first = fs.readFileSync(dshAgents, 'utf8');
    expect(first).toContain('优先使用 ego-lite');
    expect(first).toContain('<!-- flote:start -->');
    expect(first).toContain('get_handoff');
    expect(first).toContain('create_handoff');

    // 重复执行幂等
    cmdSetup('dsh');
    expect(fs.readFileSync(dshAgents, 'utf8')).toBe(first);

    const skillFile = path.join(homeDir, '.agents', 'skills', 'flote-handoff', 'SKILL.md');
    expect(fs.existsSync(skillFile)).toBe(true);
    expect(fs.readFileSync(skillFile, 'utf8')).toContain('name: flote-handoff');
  });
});

describe('MCP Handoff 工具端到端', () => {
  it('通过 MCP server 完成 create_handoff / list_handoffs / get_handoff / update_handoff 闭环', async () => {
    const server = createMcpServer();
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const createdRes = await client.callTool({
        name: 'create_handoff',
        arguments: {
          title: 'MCP 接力测试',
          fromAgent: 'dsh',
          toAgent: 'codex',
          goal: '验证 MCP 工具契约',
          nextSteps: ['在 Codex 中读取接力棒'],
        },
      });
      const created = JSON.parse((createdRes.content as Array<{ text: string }>)[0].text);
      expect(created.id).toMatch(/^ho-/);
      expect(created.uri).toBe(`flote://handoff/${created.id}`);

      const listRes = await client.callTool({ name: 'list_handoffs', arguments: {} });
      const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0].text);
      expect(listed.some((item: { id: string }) => item.id === created.id)).toBe(true);

      const gotRes = await client.callTool({
        name: 'get_handoff',
        arguments: { ref: created.uri },
      });
      const got = JSON.parse((gotRes.content as Array<{ text: string }>)[0].text);
      expect(got.kind).toBe('handoff');
      expect(got.prompt).toContain('验证 MCP 工具契约');

      const updRes = await client.callTool({
        name: 'update_handoff',
        arguments: { id: created.id, append: '已完成验收', status: 'done' },
      });
      const updated = JSON.parse((updRes.content as Array<{ text: string }>)[0].text);
      expect(updated.status).toBe('done');
      expect(updated.body).toContain('已完成验收');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

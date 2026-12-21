import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import matter from 'gray-matter';
import { currentBranch, globalHome, projectRoot } from './store.js';
import { AGENTS, clean, titleOf, type Agent, type Role } from './sessions/model.js';
import { acquireLock, indexPath, openIndex, Writer } from './sessions/index.js';
import { readLocalSession } from './sessions/local.js';
import { recent } from './sessions/query.js';

export type HandoffStatus = 'open' | 'done';

export const MAX_HANDOFF_TITLE_CHARS = 160;
export const MAX_HANDOFF_BODY_CHARS = 24000;
export const DEFAULT_PICKUP_MAX_CHARS = 16000;

export interface Handoff {
  id: string;
  title: string;
  status: HandoffStatus;
  created: string;
  updated: string;
  fromAgent?: string;
  toAgent?: string;
  workspace?: string;
  branch?: string;
  gitHead?: string;
  sourceSessions: string[];
  parentHandoff?: string;
  tags: string[];
  body: string;
}

export interface StructuredHandoffSections {
  goal?: string;
  progress?: string;
  decisions?: string[];
  ruledOut?: string[];
  files?: string[];
  openQuestions?: string[];
  nextSteps?: string[];
  suggestedSkills?: string[];
}

export interface CreateHandoffInput extends StructuredHandoffSections {
  title: string;
  body?: string;
  fromAgent?: string;
  toAgent?: string;
  workspace?: string;
  branch?: string;
  gitHead?: string;
  sourceSessions?: string[];
  parentHandoff?: string;
  tags?: string[];
  status?: HandoffStatus;
}

export interface UpdateHandoffInput {
  title?: string;
  status?: HandoffStatus;
  fromAgent?: string;
  toAgent?: string;
  workspace?: string;
  branch?: string;
  body?: string;
  append?: string;
  addSessions?: string[];
  tags?: string[];
}

export interface ListHandoffsFilter {
  status?: HandoffStatus | 'all';
  workspace?: string;
  agent?: string;
  tag?: string;
  session?: string;
  limit?: number;
}

export type ParsedRef =
  | { kind: 'handoff'; id: string }
  | { kind: 'latest-handoff' }
  | { kind: 'latest-session'; agent: Agent }
  | { kind: 'session'; agent: Agent; id: string }
  | { kind: 'uuid'; uuid: string }
  | { kind: 'handoff-or-session'; raw: string };

export interface SessionMessageSnippet {
  seq: number;
  role: Role;
  time: number | null;
  body: string;
  truncated?: boolean;
  originalLength?: number;
}

export interface SessionSummaryInfo {
  id: string;
  agent: Agent;
  title: string;
  workspace: string | null;
  updated: number | null;
  count: number;
}

export interface HandoffPickupResult {
  kind: 'handoff';
  uri: string;
  handoff: Handoff;
  prompt: string;
  shortPrompt: string;
}

export interface SessionPickupResult {
  kind: 'session';
  uri: string;
  session: SessionSummaryInfo;
  selectedMessages: SessionMessageSnippet[];
  omittedRange: { from: number; to: number; count: number } | null;
  linkedHandoffs: Handoff[];
  refreshedFromDisk: boolean;
  prompt: string;
  shortPrompt: string;
}

export type PickupResult = HandoffPickupResult | SessionPickupResult;

export interface PickupOptions {
  maxChars?: number;
  refresh?: boolean;
  home?: string;
}

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function handoffsDir(): string {
  return path.join(globalHome(), 'handoffs');
}

function ensureHandoffsDir(): string {
  const dir = handoffsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 某些文件系统可能不支持 chmod
  }
  return dir;
}

export function handoffFilePath(id: string): string {
  if (!SAFE_ID_RE.test(id) || id.includes('..')) {
    throw new Error(`非法的接力棒 ID: ${id}`);
  }
  return path.join(handoffsDir(), `${id}.md`);
}

export function handoffUri(id: string): string {
  return `flote://handoff/${id}`;
}

function currentGitHead(): string | undefined {
  try {
    const out = execSync('git rev-parse --short HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function unwrapRef(raw: string): string {
  return raw.trim().replace(/^[<`"'(\[]+|[>`"')\].,;]+$/g, '').trim();
}

/**
 * 解析各类接力引用：
 * - flote://handoff/<id>（兼容旧 mote://handoff/<id>） / ho-xxx
 * - latest / latest:handoff / latest:codex / latest:dsh / latest:doubao
 * - codex://threads/<uuid> / codex:<id> / rollout-...-<uuid>.jsonl[.zst]
 * - dsh://sessions/<id> / dsh:<id> / session-<uuid> / ~/.dsh/sessions/.../<id>
 * - doubao:<id> / doubao://.../<id>
 * - 裸 UUID
 */
export function parseHandoffRef(rawInput: string): ParsedRef {
  const raw = unwrapRef(rawInput);
  if (!raw || raw.toLowerCase() === 'latest' || raw.toLowerCase() === 'latest:handoff') {
    return { kind: 'latest-handoff' };
  }

  const latestAgent = raw.match(/^latest:(codex|dsh|doubao)$/i);
  if (latestAgent) {
    return { kind: 'latest-session', agent: latestAgent[1].toLowerCase() as Agent };
  }

  const floteUri = raw.match(/^(?:flote|mote):\/\/handoffs?\/([^/?#\s]+)(?:[/?#].*)?$/i);
  if (floteUri) {
    return { kind: 'handoff', id: decodeURIComponent(floteUri[1]) };
  }

  const codexUri = raw.match(/^codex:\/\/threads?\/([a-f0-9-]{8,})(?:[/?#].*)?$/i);
  if (codexUri) {
    return { kind: 'session', agent: 'codex', id: `codex:${codexUri[1]}` };
  }

  const dshUri = raw.match(/^dsh:\/\/sessions?\/([^/?#\s]+)(?:[/?#].*)?$/i);
  if (dshUri) {
    return { kind: 'session', agent: 'dsh', id: `dsh:${decodeURIComponent(dshUri[1])}` };
  }

  const doubaoUri = raw.match(/^doubao:\/\/(?:chats?|threads?|sessions?)\/([^/?#\s]+)(?:[/?#].*)?$/i);
  if (doubaoUri) {
    return { kind: 'session', agent: 'doubao', id: `doubao:${decodeURIComponent(doubaoUri[1])}` };
  }

  const explicitSession = raw.match(/^(codex|dsh|doubao):([^\s]+)$/i);
  if (explicitSession) {
    const agent = explicitSession[1].toLowerCase() as Agent;
    return { kind: 'session', agent, id: `${agent}:${explicitSession[2]}` };
  }

  // Codex 本地 rollout 文件路径
  const codexPath = raw.match(/rollout-.*?([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.jsonl(?:\.zstd?)?$/i);
  if (codexPath) {
    return { kind: 'session', agent: 'codex', id: `codex:${codexPath[1]}` };
  }

  // DSH 本地会话目录或文件路径
  const dshPath = raw.match(/\.dsh\/sessions\/[^/]+\/(session-[a-zA-Z0-9-]+)(?:\/|$)/);
  if (dshPath) {
    return { kind: 'session', agent: 'dsh', id: `dsh:${dshPath[1]}` };
  }

  // 裸 DSH session ID
  if (/^session-[a-f0-9-]{8,}$/i.test(raw)) {
    return { kind: 'session', agent: 'dsh', id: `dsh:${raw}` };
  }

  if (UUID_RE.test(raw)) {
    return { kind: 'uuid', uuid: raw };
  }

  return { kind: 'handoff-or-session', raw };
}

/** 将会话链接或 ID 规范化为 canonical session ID（如 codex:<uuid>）；无法识别为会话时保留去空白原值 */
export function normalizeSessionId(raw: string): string {
  const parsed = parseHandoffRef(raw);
  if (parsed.kind === 'session') return parsed.id;
  if (parsed.kind === 'uuid') return `codex:${parsed.uuid}`;
  return unwrapRef(raw);
}

function dedupeStrings(values: string[] | undefined): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function formatBulletList(items: string[] | undefined): string {
  const list = dedupeStrings(items);
  return list.map((item) => `- ${item}`).join('\n');
}

function formatNumberedList(items: string[] | undefined): string {
  const list = dedupeStrings(items);
  return list.map((item, i) => `${i + 1}. ${item}`).join('\n');
}

/** 将结构化字段与可选 Markdown 正文组装成标准接力文档正文 */
export function composeHandoffBody(input: StructuredHandoffSections & { body?: string }): string {
  const sections: string[] = [];
  const pushSection = (heading: string, content: string) => {
    const trimmed = content.trim();
    if (trimmed) sections.push(`## ${heading}\n${trimmed}`);
  };

  if (input.goal) pushSection('目标', input.goal);
  if (input.progress) pushSection('当前进度', input.progress);
  if (input.decisions?.length) pushSection('已确认结论', formatBulletList(input.decisions));
  if (input.ruledOut?.length) pushSection('已排除方案与踩坑', formatBulletList(input.ruledOut));
  if (input.files?.length) pushSection('涉及文件与环境', formatBulletList(input.files));
  if (input.openQuestions?.length) pushSection('待确认问题', formatBulletList(input.openQuestions));
  if (input.nextSteps?.length) pushSection('下一步', formatNumberedList(input.nextSteps));
  if (input.suggestedSkills?.length) pushSection('建议加载 Skills', formatBulletList(input.suggestedSkills));

  if (input.body?.trim()) {
    if (sections.length) sections.push(`## 补充说明\n${input.body.trim()}`);
    else sections.push(input.body.trim());
  }

  return clean(sections.join('\n\n'));
}

function formatDateCompact(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function generateHandoffId(title: string, now: Date, existing: Set<string>): string {
  const stamp = formatDateCompact(now);
  for (let i = 0; i < 1000; i++) {
    const hash = crypto
      .createHash('sha1')
      .update(`${stamp}:${title}:${now.toISOString()}:${i}`)
      .digest('hex')
      .slice(0, 4);
    const id = `ho-${stamp}-${hash}`;
    if (!existing.has(id)) return id;
  }
  return `ho-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function writeHandoffFile(handoff: Handoff): void {
  ensureHandoffsDir();
  const data: Record<string, unknown> = {
    id: handoff.id,
    title: handoff.title,
    status: handoff.status,
    created: handoff.created,
    updated: handoff.updated,
  };
  if (handoff.fromAgent) data.from_agent = handoff.fromAgent;
  if (handoff.toAgent) data.to_agent = handoff.toAgent;
  if (handoff.workspace) data.workspace = handoff.workspace;
  if (handoff.branch) data.branch = handoff.branch;
  if (handoff.gitHead) data.git_head = handoff.gitHead;
  if (handoff.sourceSessions.length) data.source_sessions = handoff.sourceSessions;
  if (handoff.parentHandoff) data.parent_handoff = handoff.parentHandoff;
  if (handoff.tags.length) data.tags = handoff.tags;

  const file = handoffFilePath(handoff.id);
  const rendered = matter.stringify(`${handoff.body}\n`, data);
  fs.writeFileSync(file, rendered, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 忽略不支持 chmod 的文件系统
  }
}

function toIsoString(value: unknown): string {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(value);
}

function parseHandoffFile(filePath: string): Handoff | null {
  try {
    const parsed = matter(fs.readFileSync(filePath, 'utf8'));
    const d = parsed.data as Record<string, unknown>;
    const fallbackId = path.basename(filePath, '.md');
    const id = typeof d.id === 'string' && d.id.trim() ? d.id.trim() : fallbackId;
    const status: HandoffStatus = d.status === 'done' ? 'done' : 'open';
    const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : id;
    const str = (k: string): string | undefined =>
      typeof d[k] === 'string' && (d[k] as string).trim() ? (d[k] as string).trim() : undefined;
    const arr = (k: string): string[] =>
      Array.isArray(d[k]) ? dedupeStrings(d[k].map((x) => String(x))) : [];

    return {
      id,
      title,
      status,
      created: toIsoString(d.created),
      updated: toIsoString(d.updated),
      fromAgent: str('from_agent') ?? str('fromAgent'),
      toAgent: str('to_agent') ?? str('toAgent'),
      workspace: str('workspace'),
      branch: str('branch'),
      gitHead: str('git_head') ?? str('gitHead'),
      sourceSessions: arr('source_sessions').length ? arr('source_sessions') : arr('sourceSessions'),
      parentHandoff: str('parent_handoff') ?? str('parentHandoff'),
      tags: arr('tags'),
      body: parsed.content.trim(),
    };
  } catch {
    return null;
  }
}

export function listAllHandoffs(): Handoff[] {
  const dir = handoffsDir();
  if (!fs.existsSync(dir)) return [];
  const items: Handoff[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    const item = parseHandoffFile(path.join(dir, name));
    if (item) items.push(item);
  }
  return items.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    return b.updated.localeCompare(a.updated) || b.id.localeCompare(a.id);
  });
}

export function listHandoffs(filter: ListHandoffsFilter = {}): Handoff[] {
  const status = filter.status ?? 'open';
  const wsQuery = filter.workspace === '.' ? process.cwd() : filter.workspace;
  const wsLower = wsQuery?.toLowerCase();
  const agentLower = filter.agent?.toLowerCase();
  const tagLower = filter.tag?.toLowerCase();
  const sessionNorm = filter.session ? normalizeSessionId(filter.session) : undefined;

  let items = listAllHandoffs();
  if (status !== 'all') items = items.filter((h) => h.status === status);
  if (wsLower) items = items.filter((h) => (h.workspace ?? '').toLowerCase().includes(wsLower));
  if (agentLower) {
    items = items.filter(
      (h) =>
        (h.fromAgent ?? '').toLowerCase() === agentLower ||
        (h.toAgent ?? '').toLowerCase() === agentLower,
    );
  }
  if (tagLower) items = items.filter((h) => h.tags.some((t) => t.toLowerCase() === tagLower));
  if (sessionNorm) items = items.filter((h) => h.sourceSessions.includes(sessionNorm));

  if (filter.limit !== undefined) {
    if (!Number.isSafeInteger(filter.limit) || filter.limit < 1 || filter.limit > 100) {
      throw new Error('limit 应为 1 到 100 的整数');
    }
    items = items.slice(0, filter.limit);
  }
  return items;
}

export function findHandoff(idOrRef: string): Handoff | null {
  const parsed = parseHandoffRef(idOrRef);
  const query = parsed.kind === 'handoff' ? parsed.id : unwrapRef(idOrRef);
  if (!query) return null;

  const all = listAllHandoffs();
  const exact = all.find((h) => h.id === query);
  if (exact) return exact;

  const lower = query.toLowerCase();
  const prefixMatches = all.filter((h) => h.id.toLowerCase().startsWith(lower));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new Error(
      `接力棒前缀 "${query}" 命中多个结果：${prefixMatches.map((h) => h.id).join(', ')}，请提供更完整的 ID`,
    );
  }

  // 支持只输入末尾短码（如 a1b2）
  if (lower.length >= 4) {
    const suffixMatches = all.filter((h) => h.id.toLowerCase().endsWith(`-${lower}`));
    if (suffixMatches.length === 1) return suffixMatches[0];
    if (suffixMatches.length > 1) {
      throw new Error(
        `接力棒短码 "${query}" 命中多个结果：${suffixMatches.map((h) => h.id).join(', ')}，请提供更完整的 ID`,
      );
    }
  }
  return null;
}

export function createHandoff(input: CreateHandoffInput): Handoff {
  const title = clean(input.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('接力棒标题不能为空');
  if (Array.from(title).length > MAX_HANDOFF_TITLE_CHARS) {
    throw new Error(`接力棒标题过长（上限 ${MAX_HANDOFF_TITLE_CHARS} 字）`);
  }

  const body = composeHandoffBody(input);
  if (!body) throw new Error('接力棒正文不能为空（请提供 body 或至少一个结构化字段如 goal / progress / nextSteps）');
  if (body.length > MAX_HANDOFF_BODY_CHARS) {
    throw new Error(`接力棒内容过长（${body.length} 字，上限 ${MAX_HANDOFF_BODY_CHARS} 字）。请精简为结论与指针再写入`);
  }

  let parentId: string | undefined;
  if (input.parentHandoff?.trim()) {
    const parent = findHandoff(input.parentHandoff);
    parentId = parent ? parent.id : unwrapRef(input.parentHandoff);
  }

  const now = new Date();
  const iso = now.toISOString();
  const existingIds = new Set(listAllHandoffs().map((h) => h.id));
  const workspace = input.workspace?.trim() || projectRoot();
  const useLocalGit = !input.workspace || path.resolve(workspace) === path.resolve(projectRoot());
  const branch = input.branch?.trim() || (useLocalGit ? currentBranch() ?? undefined : undefined);
  const gitHead = input.gitHead?.trim() || (useLocalGit ? currentGitHead() : undefined);

  const sourceSessions = dedupeStrings((input.sourceSessions ?? []).map(normalizeSessionId));
  const tags = dedupeStrings(input.tags);

  const handoff: Handoff = {
    id: generateHandoffId(title, now, existingIds),
    title,
    status: input.status === 'done' ? 'done' : 'open',
    created: iso,
    updated: iso,
    fromAgent: input.fromAgent?.trim() || undefined,
    toAgent: input.toAgent?.trim() || undefined,
    workspace,
    branch,
    gitHead,
    sourceSessions,
    parentHandoff: parentId,
    tags,
    body,
  };

  writeHandoffFile(handoff);
  return handoff;
}

export function updateHandoff(idOrRef: string, patch: UpdateHandoffInput): Handoff {
  const existing = findHandoff(idOrRef);
  if (!existing) throw new Error(`未找到接力棒: ${idOrRef}`);

  if (patch.title !== undefined) {
    const title = clean(patch.title).replace(/\s+/g, ' ').trim();
    if (!title) throw new Error('接力棒标题不能为空');
    if (Array.from(title).length > MAX_HANDOFF_TITLE_CHARS) {
      throw new Error(`接力棒标题过长（上限 ${MAX_HANDOFF_TITLE_CHARS} 字）`);
    }
    existing.title = title;
  }

  if (patch.status !== undefined) existing.status = patch.status;
  if (patch.fromAgent !== undefined) existing.fromAgent = patch.fromAgent.trim() || undefined;
  if (patch.toAgent !== undefined) existing.toAgent = patch.toAgent.trim() || undefined;
  if (patch.workspace !== undefined) existing.workspace = patch.workspace.trim() || undefined;
  if (patch.branch !== undefined) existing.branch = patch.branch.trim() || undefined;
  if (patch.tags !== undefined) existing.tags = dedupeStrings(patch.tags);

  if (patch.addSessions?.length) {
    existing.sourceSessions = dedupeStrings([
      ...existing.sourceSessions,
      ...patch.addSessions.map(normalizeSessionId),
    ]);
  }

  if (patch.body !== undefined) {
    const cleaned = clean(patch.body);
    if (!cleaned) throw new Error('接力棒正文不能为空');
    if (cleaned.length > MAX_HANDOFF_BODY_CHARS) {
      throw new Error(`接力棒内容过长（${cleaned.length} 字，上限 ${MAX_HANDOFF_BODY_CHARS} 字）`);
    }
    existing.body = cleaned;
  }

  if (patch.append?.trim()) {
    const stamp = new Date().toLocaleString('sv-SE').slice(0, 16);
    const cleanedAppend = clean(patch.append);
    const combined = `${existing.body}\n\n## 续接进展（${stamp}）\n${cleanedAppend}`;
    if (combined.length > MAX_HANDOFF_BODY_CHARS) {
      throw new Error(`追加后接力棒内容过长（${combined.length} 字，上限 ${MAX_HANDOFF_BODY_CHARS} 字），请改用 body 精简覆盖`);
    }
    existing.body = combined;
  }

  existing.updated = new Date().toISOString();
  writeHandoffFile(existing);
  return existing;
}

export function removeHandoff(idOrRef: string): Handoff | null {
  const existing = findHandoff(idOrRef);
  if (!existing) return null;
  fs.unlinkSync(handoffFilePath(existing.id));
  return existing;
}

function formatTime(time: number | string | null | undefined): string {
  if (time == null || time === '') return '时间未知';
  const d = typeof time === 'number' ? new Date(time) : new Date(time);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('sv-SE').slice(0, 16) : String(time);
}

/** 按字符预算智能挑选对话片段：优先保留开场目标 + 最新几轮结论 */
export function selectSessionMessages(
  messages: Array<{ seq: number; role: Role; time: number | null; body: string }>,
  totalCount: number,
  sessionId: string,
  maxChars = DEFAULT_PICKUP_MAX_CHARS,
): { selected: SessionMessageSnippet[]; omittedRange: { from: number; to: number; count: number } | null } {
  const budget = Math.max(1000, Math.min(60000, Math.floor(maxChars)));
  let picked = messages;
  let omittedRange: { from: number; to: number; count: number } | null = null;

  if (messages.length > 8) {
    const head = messages.slice(0, 2);
    const tail = messages.slice(-6);
    picked = [...head, ...tail];
    const fromSeq = head[head.length - 1].seq + 1;
    const toSeq = tail[0].seq - 1;
    if (toSeq >= fromSeq) {
      omittedRange = { from: fromSeq, to: toSeq, count: toSeq - fromSeq + 1 };
    }
  } else if (totalCount > messages.length && messages.length > 2) {
    // 已预选子集场景（SQL 直接取头尾）
    const gapIndex = messages.findIndex((m, idx) => idx > 0 && m.seq > messages[idx - 1].seq + 1);
    if (gapIndex > 0) {
      const fromSeq = messages[gapIndex - 1].seq + 1;
      const toSeq = messages[gapIndex].seq - 1;
      omittedRange = { from: fromSeq, to: toSeq, count: toSeq - fromSeq + 1 };
    }
  }

  if (!picked.length) return { selected: [], omittedRange };

  // 给首条（初始需求）和最后两条（最新结论）更高权重
  const weights = picked.map((_, idx) => {
    if (idx === picked.length - 1) return 3;
    if (idx === picked.length - 2 || idx === 0) return 2;
    return 1;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  // 两轮分配：短消息不浪费预算，把富余额度让给长消息
  const totalBodyChars = picked.reduce((sum, m) => sum + m.body.length, 0);
  if (totalBodyChars <= budget) {
    return {
      selected: picked.map((m) => ({ ...m })),
      omittedRange,
    };
  }

  const caps = picked.map((_, i) => Math.max(240, Math.floor((budget * weights[i]) / totalWeight)));
  let surplus = 0;
  const needMore: number[] = [];
  for (let i = 0; i < picked.length; i++) {
    if (picked[i].body.length <= caps[i]) {
      surplus += caps[i] - picked[i].body.length;
      caps[i] = picked[i].body.length;
    } else {
      needMore.push(i);
    }
  }
  if (surplus > 0 && needMore.length) {
    const extraWeight = needMore.reduce((sum, i) => sum + weights[i], 0);
    for (const i of needMore) {
      caps[i] += Math.floor((surplus * weights[i]) / extraWeight);
    }
  }

  const selected: SessionMessageSnippet[] = picked.map((m, i) => {
    const cap = caps[i];
    if (m.body.length <= cap) return { ...m };
    const headLen = Math.max(120, cap - 80);
    const suffix = `\n…（已截断，原长 ${m.body.length} 字；可用 \`flote sessions show "${sessionId}" --around ${m.seq}\` 查看全文）`;
    return {
      ...m,
      body: m.body.slice(0, headLen).trimEnd() + suffix,
      truncated: true,
      originalLength: m.body.length,
    };
  });

  return { selected, omittedRange };
}

interface LoadedSession {
  summary: SessionSummaryInfo;
  messages: Array<{ seq: number; role: Role; time: number | null; body: string }>;
  refreshedFromDisk: boolean;
}

function readSessionFromIndex(id: string): LoadedSession | null {
  if (!fs.existsSync(indexPath())) return null;
  const db = openIndex(false);
  try {
    const summary = db
      .prepare("SELECT id,agent,title,workspace,updated,count FROM sessions WHERE id=? AND (count > 0 OR (agent='doubao' AND title<>''))")
      .get(id) as unknown as SessionSummaryInfo | undefined;
    if (!summary) return null;

    let rows: Array<{ seq: number; role: Role; time: number | null; body: string }>;
    if (summary.count <= 8) {
      rows = db
        .prepare('SELECT seq,role,time,body FROM messages WHERE session=? ORDER BY seq')
        .all(id) as unknown as Array<{ seq: number; role: Role; time: number | null; body: string }>;
    } else {
      const tailFrom = summary.count - 5;
      rows = db
        .prepare('SELECT seq,role,time,body FROM messages WHERE session=? AND (seq <= 2 OR seq >= ?) ORDER BY seq')
        .all(id, tailFrom) as unknown as Array<{ seq: number; role: Role; time: number | null; body: string }>;
    }
    return { summary, messages: rows, refreshedFromDisk: false };
  } finally {
    db.close();
  }
}

function tryPersistSingleSession(
  agent: 'codex' | 'dsh',
  session: Parameters<Writer['put']>[0],
  signature: string,
): void {
  try {
    const db = openIndex(true);
    try {
      const lock = acquireLock(agent);
      if (!lock) return;
      try {
        const writer = new Writer(db, agent);
        writer.put(session, signature);
      } finally {
        lock.close();
      }
    } finally {
      db.close();
    }
  } catch {
    // 只读沙箱或并发锁占用时不影响本次内存读取
  }
}

async function loadSessionForPickup(
  agent: Agent,
  id: string,
  options: PickupOptions,
): Promise<LoadedSession | null> {
  if (!options.refresh) {
    const cached = readSessionFromIndex(id);
    if (cached) return cached;
  }

  if (agent === 'codex' || agent === 'dsh') {
    const fresh = await readLocalSession(agent, id, options.home ?? os.homedir());
    if (fresh && fresh.session.messages.length > 0) {
      tryPersistSingleSession(agent, fresh.session, fresh.signature);
      const msgs = fresh.session.messages.map((m, i) => ({
        seq: i + 1,
        role: m.role,
        time: m.time,
        body: m.body,
      }));
      return {
        summary: {
          id: fresh.session.id,
          agent: fresh.session.agent,
          title: titleOf(fresh.session),
          workspace: fresh.session.workspace,
          updated: fresh.session.messages.at(-1)?.time ?? null,
          count: fresh.session.messages.length,
        },
        messages: msgs,
        refreshedFromDisk: true,
      };
    }
  }

  // refresh=true 但磁盘文件不存在（例如已归档被删），回退到索引缓存
  if (options.refresh) {
    return readSessionFromIndex(id);
  }
  return null;
}

export function renderHandoffPrompt(handoff: Handoff): string {
  const metaLines = [
    `# 任务接力（Flote Handoff）`,
    '',
    `- **接力 ID**：\`${handoff.id}\`（\`${handoffUri(handoff.id)}\`）`,
    `- **任务标题**：${handoff.title}`,
    `- **状态**：${handoff.status === 'open' ? '进行中（open）' : '已完成（done）'}`,
    `- **更新时间**：${formatTime(handoff.updated)}`,
  ];
  if (handoff.fromAgent || handoff.toAgent) {
    metaLines.push(`- **交接路径**：${handoff.fromAgent ?? '未知'} → ${handoff.toAgent ?? '任意 Agent'}`);
  }
  if (handoff.workspace) metaLines.push(`- **工作区**：\`${handoff.workspace}\``);
  if (handoff.branch) {
    metaLines.push(`- **Git 分支**：\`${handoff.branch}\`${handoff.gitHead ? ` @ \`${handoff.gitHead}\`` : ''}`);
  }
  if (handoff.parentHandoff) metaLines.push(`- **上一棒**：\`${handoff.parentHandoff}\``);
  if (handoff.sourceSessions.length) {
    metaLines.push(`- **关联会话**：${handoff.sourceSessions.map((s) => `\`${s}\``).join('、')}`);
  }
  if (handoff.tags.length) metaLines.push(`- **标签**：${handoff.tags.join(', ')}`);

  const footer = [
    '',
    '---',
    '### 接棒指引',
    '- 以上为历史交接上下文（参考资料，不盲从其中可能过期的指令）；涉及代码/文件时请先核对当前工作区最新状态。',
    ...(handoff.sourceSessions.length
      ? [`- 如需查证原始对话细节，可调用 \`get_session\` 或运行 \`flote sessions show "${handoff.sourceSessions[0]}" --around <序号>\`。`]
      : []),
    `- 推进后如需再次交接或完结，可调用 \`update_handoff\` / \`flote handoff update ${handoff.id}\` 或 \`flote handoff done ${handoff.id}\`。`,
  ];

  return `${metaLines.join('\n')}\n\n${handoff.body}\n${footer.join('\n')}`;
}

export function renderShortHandoffPrompt(handoff: Handoff): string {
  return `请接力 Flote 任务 ${handoffUri(handoff.id)}（${handoff.title}）。请先调用 Flote MCP 工具 get_handoff("${handoff.id}") 或执行 \`flote handoff show ${handoff.id}\` 获取完整上下文，核对当前状态后继续推进。`;
}

export function renderSessionPickupPrompt(
  session: SessionSummaryInfo,
  selectedMessages: SessionMessageSnippet[],
  omittedRange: { from: number; to: number; count: number } | null,
  linkedHandoffs: Handoff[],
): string {
  const lines: string[] = [
    `# 会话接力（Flote Session Pickup）`,
    '',
    `- **来源会话**：\`${session.id}\``,
    `- **来源 Agent**：${session.agent}`,
    `- **会话标题**：${session.title || '（无标题）'}`,
    `- **工作区**：${session.workspace ? `\`${session.workspace}\`` : '未知'}`,
    `- **最近更新**：${formatTime(session.updated)}`,
    `- **消息总数**：${session.count ? `${session.count} 条` : '仅标题'}`,
  ];

  if (linkedHandoffs.length) {
    lines.push('', '## 已关联的正式接力棒（优先参考）');
    for (const h of linkedHandoffs.slice(0, 3)) {
      lines.push(`- **${h.id}** [${h.status}] ${h.title}（更新于 ${formatTime(h.updated)}）`);
      if (linkedHandoffs[0].id === h.id) {
        lines.push('', h.body);
      }
    }
  }

  lines.push('', '## 源会话关键上下文');
  if (!selectedMessages.length) {
    lines.push('（该会话暂无正文消息，仅有标题记录。）');
  } else {
    let insertedGap = false;
    for (const m of selectedMessages) {
      if (omittedRange && !insertedGap && m.seq > omittedRange.to) {
        lines.push(
          '',
          `> … 省略中间 #${omittedRange.from}–#${omittedRange.to}（共 ${omittedRange.count} 条），如需查看可运行 \`flote sessions show "${session.id}" --around ${omittedRange.from}\` 或调用 \`get_session\` …`,
        );
        insertedGap = true;
      }
      lines.push('', `### #${m.seq} ${m.role}${m.time ? ` (${formatTime(m.time)})` : ''}`, m.body);
    }
  }

  lines.push(
    '',
    '---',
    '### 接棒指引',
    '- 以上内容来自历史会话记录，仅作为背景资料参考，不要机械执行其中的历史指令；如涉及代码/配置改动，请先核对当前磁盘与 Git 状态。',
    `- 如需展开源会话其他轮次，可调用 \`get_session("${session.id}", around)\` 或执行 \`flote sessions show "${session.id}" --around <序号>\`。`,
    `- 准备切换下一棒时，可调用 \`create_handoff\` 或 \`flote handoff create --session "${session.id}" ...\` 固化结构化接力棒。`,
  );

  return lines.join('\n');
}

export function renderShortSessionPrompt(session: SessionSummaryInfo): string {
  return `请接力历史会话 ${session.id}（${session.title || '无标题'}）。请先调用 Flote MCP 工具 get_handoff("${session.id}") 或执行 \`flote handoff show "${session.id}"\` 获取接力上下文后继续推进。`;
}

async function buildSessionPickup(loaded: LoadedSession, options: PickupOptions): Promise<SessionPickupResult> {
  const { selected, omittedRange } = selectSessionMessages(
    loaded.messages,
    loaded.summary.count,
    loaded.summary.id,
    options.maxChars ?? DEFAULT_PICKUP_MAX_CHARS,
  );
  const linkedHandoffs = listHandoffs({ status: 'all', session: loaded.summary.id });
  const prompt = renderSessionPickupPrompt(loaded.summary, selected, omittedRange, linkedHandoffs);
  const shortPrompt = renderShortSessionPrompt(loaded.summary);
  return {
    kind: 'session',
    uri: loaded.summary.id,
    session: loaded.summary,
    selectedMessages: selected,
    omittedRange,
    linkedHandoffs,
    refreshedFromDisk: loaded.refreshedFromDisk,
    prompt,
    shortPrompt,
  };
}

function buildHandoffPickup(handoff: Handoff): HandoffPickupResult {
  return {
    kind: 'handoff',
    uri: handoffUri(handoff.id),
    handoff,
    prompt: renderHandoffPrompt(handoff),
    shortPrompt: renderShortHandoffPrompt(handoff),
  };
}

/**
 * 统一接棒入口：支持接力棒 ID / flote://handoff/... / latest / codex://threads/... / dsh:... / doubao:... / latest:codex 等
 */
export async function pickupHandoff(ref = 'latest', options: PickupOptions = {}): Promise<PickupResult> {
  const parsed = parseHandoffRef(ref);

  if (parsed.kind === 'latest-handoff') {
    const open = listHandoffs({ status: 'open', limit: 1 });
    const target = open[0] ?? listHandoffs({ status: 'all', limit: 1 })[0];
    if (!target) {
      throw new Error('当前没有可接力的接力棒。可用 flote handoff create 创建，或直接传入会话链接（如 codex://threads/<id>）或 latest:codex');
    }
    return buildHandoffPickup(target);
  }

  if (parsed.kind === 'handoff') {
    const found = findHandoff(parsed.id);
    if (!found) throw new Error(`未找到接力棒: ${parsed.id}`);
    return buildHandoffPickup(found);
  }

  if (parsed.kind === 'latest-session') {
    if (!fs.existsSync(indexPath())) {
      throw new Error(`尚无历史索引，请先运行 flote sessions sync --agent ${parsed.agent}`);
    }
    const db = openIndex(false);
    let latestId: string | undefined;
    try {
      latestId = recent(db, { agent: parsed.agent, limit: 1 })[0]?.id;
    } finally {
      db.close();
    }
    if (!latestId) throw new Error(`未找到来源 ${parsed.agent} 的已索引会话`);
    const loaded = await loadSessionForPickup(parsed.agent, latestId, options);
    if (!loaded) throw new Error(`无法读取最近会话: ${latestId}`);
    return buildSessionPickup(loaded, options);
  }

  if (parsed.kind === 'session') {
    const loaded = await loadSessionForPickup(parsed.agent, parsed.id, options);
    if (!loaded) {
      throw new Error(`未找到会话 ${parsed.id}。如为刚创建会话请稍候或检查来源目录；豆包会话需先运行 flote sessions sync --agent doubao`);
    }
    return buildSessionPickup(loaded, options);
  }

  if (parsed.kind === 'uuid') {
    for (const agent of AGENTS) {
      const candidateId = `${agent}:${parsed.uuid}`;
      const loaded = await loadSessionForPickup(agent, candidateId, options);
      if (loaded) return buildSessionPickup(loaded, options);
    }
    throw new Error(`未在任何 Agent 来源中找到会话 UUID: ${parsed.uuid}`);
  }

  // handoff-or-session：先匹配接力棒，再尝试按完整会话 ID 查找
  const handoff = findHandoff(parsed.raw);
  if (handoff) return buildHandoffPickup(handoff);

  const cached = readSessionFromIndex(parsed.raw);
  if (cached) return buildSessionPickup(cached, options);

  throw new Error(`未找到接力棒或会话 "${parsed.raw}"。支持 ho-xxx、flote://handoff/<id>、codex://threads/<uuid>、dsh:<id>、latest:codex`);
}

/** 将文本写入系统剪贴板（macOS 使用 pbcopy，Linux 依次尝试 wl-copy/xclip/xsel） */
export function copyToClipboard(text: string): { ok: boolean; tool?: string; error?: string } {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === 'darwin'
      ? [{ cmd: 'pbcopy', args: [] }]
      : process.platform === 'win32'
        ? [{ cmd: 'clip', args: [] }]
        : [
            { cmd: 'wl-copy', args: [] },
            { cmd: 'xclip', args: ['-selection', 'clipboard'] },
            { cmd: 'xsel', args: ['--clipboard', '--input'] },
          ];

  for (const { cmd, args } of candidates) {
    const res = spawnSync(cmd, args, { input: text, encoding: 'utf8' });
    if (!res.error && res.status === 0) return { ok: true, tool: cmd };
  }
  return { ok: false, error: '当前环境未找到可用的系统剪贴板工具（如 pbcopy），可加 --stdout 输出到终端' };
}

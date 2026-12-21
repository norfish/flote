import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import matter from 'gray-matter';
import { MAX_GLOBAL_MEMORIES, MAX_MEMORY_CHARS, MAX_PROJECT_MEMORIES } from './policy.js';

export type Scope = 'global' | 'project';

export interface Memory {
  id: string;
  tags: string[];
  created: string;
  updated: string;
  content: string;
  scope: Scope;
  /** 项目记忆所属分支（非 git 环境为 undefined） */
  branch?: string;
}

/** 已有安装继续读写同一目录，新安装使用 Flote 名称（依次兼容 mote 与 cross-memory）。 */
function storageRoot(parent: string, inGit = false): string {
  const current = path.join(parent, inGit ? 'flote' : '.flote');
  if (fs.existsSync(current)) return current;
  for (const name of ['mote', 'cross-memory']) {
    const candidate = path.join(parent, inGit ? name : `.${name}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return current;
}

export function globalHome(): string {
  return (
    process.env.FLOTE_HOME ??
    process.env.MOTE_HOME ??
    process.env.CROSS_MEMORY_HOME ??
    storageRoot(os.homedir())
  );
}

/** 项目根：git rev-parse --show-toplevel，失败回退 cwd */
export function projectRoot(): string {
  try {
    const out = execSync('git rev-parse --show-toplevel', {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    if (out) return out;
  } catch {
    // 不在 git 仓库中
  }
  return process.cwd();
}

/** git 元数据目录（绝对路径）；不在 git 仓库时返回 null */
export function gitDir(): string | null {
  try {
    const out = execSync('git rev-parse --absolute-git-dir', {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    if (out) return out;
  } catch {
    // 不在 git 仓库中
  }
  return null;
}

/** 当前分支名；detached HEAD 时返回 detached-<短sha>；非 git 仓库返回 null */
export function currentBranch(): string | null {
  try {
    const branch = execSync('git branch --show-current', {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    if (branch) return branch;
    const sha = execSync('git rev-parse --short HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    if (sha) return `detached-${sha}`;
  } catch {
    // 不在 git 仓库中或仓库无提交
  }
  return null;
}

/** 分支名转目录名：slug + hash，避免 feature/foo 与 feature-foo 冲突 */
function branchDirName(branch: string): string {
  const slug = branch
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const hash = crypto.createHash('sha1').update(branch).digest('hex').slice(0, 8);
  return `${slug || 'branch'}-${hash}`;
}

/** 工作区启用 Git 后，将已有项目记忆迁入当前分支，遇到同名文件保留原件。 */
function migrateLegacyMemories(target: string): void {
  const root = projectRoot();
  if (root === os.homedir()) return;
  const legacy = path.join(storageRoot(root), 'memories');
  if (!fs.existsSync(legacy)) return;
  fs.mkdirSync(target, { recursive: true });
  for (const name of fs.readdirSync(legacy)) {
    if (!name.endsWith('.md') || fs.existsSync(path.join(target, name))) continue;
    fs.renameSync(path.join(legacy, name), path.join(target, name));
  }
  if (fs.readdirSync(legacy).length) return;
  fs.rmdirSync(legacy);
  const parent = path.dirname(legacy);
  if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
}

export function memoriesDir(scope: Scope): string {
  if (scope === 'global') return path.join(globalHome(), 'memories');
  const gd = gitDir();
  const branch = currentBranch();
  if (gd && branch) {
    const target = path.join(storageRoot(gd, true), 'memories', branchDirName(branch));
    migrateLegacyMemories(target);
    return target;
  }
  // 非 git 仓库：回退到项目根下的工作区目录
  return path.join(storageRoot(projectRoot()), 'memories');
}

function memoryFile(dir: string, id: string): string {
  return path.join(dir, `${id}.md`);
}

function slugify(content: string): string {
  const words = content.trim().split(/\s+/).slice(0, 4).join('-');
  const slug = words
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'memory';
}

function generateId(content: string, existing: Set<string>): string {
  const base = slugify(content);
  for (let i = 0; i < 1000; i++) {
    const hash = crypto.createHash('sha1').update(`${content}#${i}`).digest('hex').slice(0, 4);
    const id = `${base}-${hash}`;
    if (!existing.has(id)) return id;
  }
  return `${base}-${crypto.randomBytes(4).toString('hex')}`;
}

function writeMemory(dir: string, memory: Memory): void {
  const file = matter.stringify(`${memory.content}\n`, {
    id: memory.id,
    tags: memory.tags,
    created: memory.created,
    updated: memory.updated,
  });
  fs.writeFileSync(memoryFile(dir, memory.id), file, 'utf8');
}

/** 新增记忆被拒绝时抛出（长度/重复/条数上限），message 面向调用方可直接展示 */
export class AddMemoryError extends Error {}

function normalizeContent(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function addMemory(scope: Scope, content: string, tags: string[] = []): Memory {
  const text = content.trim();
  if (text.length > MAX_MEMORY_CHARS) {
    throw new AddMemoryError(
      `记忆内容过长（${text.length} 字，上限 ${MAX_MEMORY_CHARS} 字）。请精简为一句可复用的结论再写入`,
    );
  }
  const dir = memoriesDir(scope);
  const existing = listMemories(scope);
  const norm = normalizeContent(text);
  const dup = existing.find((m) => {
    const e = normalizeContent(m.content);
    return e === norm || e.includes(norm) || norm.includes(e);
  });
  if (dup) {
    throw new AddMemoryError(
      `已有相似记忆 ${dup.id}（${dup.content.replace(/\s+/g, ' ').slice(0, 40)}）。如需更新请用 edit 修改原条目，避免重复`,
    );
  }
  const limit = scope === 'global' ? MAX_GLOBAL_MEMORIES : MAX_PROJECT_MEMORIES;
  if (existing.length >= limit) {
    throw new AddMemoryError(
      `${scope === 'global' ? '全局' : '当前分支项目'}记忆已达上限（${limit} 条）。请先清理或合并旧记忆（list/remove/edit）再新增`,
    );
  }
  fs.mkdirSync(dir, { recursive: true });
  const existingIds = new Set(existing.map((m) => m.id));
  const now = new Date().toISOString();
  const memory: Memory = {
    id: generateId(text, existingIds),
    tags,
    created: now,
    updated: now,
    content: text,
    scope,
    branch: scope === 'project' ? currentBranch() ?? undefined : undefined,
  };
  writeMemory(dir, memory);
  return memory;
}

export function listMemories(scope: Scope): Memory[] {
  const dir = memoriesDir(scope);
  if (!fs.existsSync(dir)) return [];
  const branch = scope === 'project' ? currentBranch() ?? undefined : undefined;
  const memories: Memory[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.md')) continue;
    try {
      const parsed = matter(fs.readFileSync(path.join(dir, name), 'utf8'));
      const d = parsed.data as Record<string, unknown>;
      const toIso = (v: unknown): string => (v ? new Date(v as string).toISOString() : '');
      memories.push({
        id: typeof d.id === 'string' ? d.id : name.replace(/\.md$/, ''),
        tags: Array.isArray(d.tags) ? d.tags.map(String) : [],
        created: toIso(d.created),
        updated: toIso(d.updated),
        content: parsed.content.trim(),
        scope,
        branch,
      });
    } catch {
      // 跳过无法解析的文件
    }
  }
  return memories.sort((a, b) => b.updated.localeCompare(a.updated));
}

export function listAllMemories(): Memory[] {
  return [...listMemories('project'), ...listMemories('global')];
}

/** 按 id 查找；未指定 scope 时先项目后全局 */
export function findMemory(id: string, scope?: Scope): Memory | null {
  const scopes: Scope[] = scope ? [scope] : ['project', 'global'];
  for (const s of scopes) {
    const found = listMemories(s).find((m) => m.id === id);
    if (found) return found;
  }
  return null;
}

/** 对内容和 tags 做大小写不敏感的子串匹配 */
export function searchMemories(query: string, scope?: Scope): Memory[] {
  const q = query.toLowerCase();
  const pool = scope ? listMemories(scope) : listAllMemories();
  return pool.filter(
    (m) =>
      m.content.toLowerCase().includes(q) ||
      m.tags.some((t) => t.toLowerCase().includes(q)),
  );
}

export function updateMemoryContent(id: string, content: string, scope?: Scope): Memory | null {
  const m = findMemory(id, scope);
  if (!m) return null;
  m.content = content.trim();
  m.updated = new Date().toISOString();
  writeMemory(memoriesDir(m.scope), m);
  return m;
}

/** 文件被外部编辑器修改后调用：从磁盘重读并仅更新 updated 字段 */
export function touchUpdated(id: string, scope?: Scope): Memory | null {
  const m = findMemory(id, scope);
  if (!m) return null;
  m.updated = new Date().toISOString();
  writeMemory(memoriesDir(m.scope), m);
  return m;
}

export function memoryFilePath(id: string, scope: Scope): string {
  return memoryFile(memoriesDir(scope), id);
}

export function removeMemory(id: string, scope?: Scope): boolean {
  const m = findMemory(id, scope);
  if (!m) return false;
  fs.unlinkSync(memoryFile(memoriesDir(m.scope), m.id));
  return true;
}

import { spawnSync } from 'node:child_process';
import * as store from '../store.js';
import { syncTraeRulesIfExists } from '../trae-rules.js';

/** 写入操作后，若项目内已有 Trae 规则文件则自动同步 */
function afterWrite(): void {
  const synced = syncTraeRulesIfExists(store.projectRoot());
  if (synced) console.log(`已同步 Trae 规则文件: ${synced}`);
}

export function cmdAdd(content: string[], opts: { global?: boolean; tags?: string }): void {
  const text = content.join(' ').trim();
  if (!text) {
    console.error('内容不能为空');
    process.exitCode = 1;
    return;
  }
  const tags = opts.tags
    ? opts.tags.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const scope: store.Scope = opts.global ? 'global' : 'project';
  let m: store.Memory;
  try {
    m = store.addMemory(scope, text, tags);
  } catch (e) {
    if (e instanceof store.AddMemoryError) {
      console.error(`未添加：${e.message}`);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
  const branch = m.branch ? `（分支: ${m.branch}）` : '';
  console.log(`已添加${opts.global ? '全局' : '项目'}记忆${branch}: ${m.id}`);
  afterWrite();
}

function printMemories(memories: store.Memory[]): void {
  if (!memories.length) {
    console.log('暂无记忆');
    return;
  }
  for (const m of memories) {
    const scope = m.scope === 'global' ? '全局' : `项目${m.branch ? `@${m.branch}` : ''}`;
    const tags = m.tags.length ? ` tags:${m.tags.join(',')}` : '';
    const summary = m.content.replace(/\s+/g, ' ').slice(0, 60);
    console.log(`[${scope}] ${m.id}${tags} (updated: ${m.updated})`);
    console.log(`  ${summary}`);
  }
}

export function cmdList(opts: { global?: boolean; all?: boolean }): void {
  const memories = opts.global ? store.listMemories('global') : store.listAllMemories();
  printMemories(memories);
}

export function cmdSearch(query: string, opts: { global?: boolean; all?: boolean }): void {
  const memories = store.searchMemories(query, opts.global ? 'global' : undefined);
  printMemories(memories);
}

export function cmdEdit(id: string, opts: { global?: boolean; content?: string }): void {
  const scope: store.Scope | undefined = opts.global ? 'global' : undefined;
  const m = store.findMemory(id, scope);
  if (!m) {
    console.error(`未找到记忆: ${id}`);
    process.exitCode = 1;
    return;
  }
  if (opts.content !== undefined) {
    store.updateMemoryContent(id, opts.content, scope);
  } else {
    const editor = process.env.EDITOR || 'vi';
    const file = store.memoryFilePath(m.id, m.scope);
    const res = spawnSync(editor, [file], { stdio: 'inherit' });
    if (res.status !== 0) {
      console.error(`编辑器退出异常（${editor}）`);
      process.exitCode = 1;
      return;
    }
    store.touchUpdated(id, m.scope);
  }
  console.log(`已更新: ${m.id}`);
  afterWrite();
}

export function cmdRemove(id: string, opts: { global?: boolean }): void {
  const ok = store.removeMemory(id, opts.global ? 'global' : undefined);
  if (!ok) {
    console.error(`未找到记忆: ${id}`);
    process.exitCode = 1;
    return;
  }
  console.log(`已删除: ${id}`);
  afterWrite();
}

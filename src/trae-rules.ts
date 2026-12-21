import fs from 'node:fs';
import path from 'node:path';
import { listAllMemories, type Memory } from './store.js';
import { POLICY_LINES } from './policy.js';

export function traeRulesPath(root: string): string {
  return path.join(root, '.trae', 'rules', 'flote.md');
}

function legacyRulesPath(root: string): string | null {
  for (const [name, prefix] of [
    ['mote.md', '<!-- 本文件由 Mote 自动生成'],
    ['cross-memory.md', '<!-- 本文件由 cross-memory 自动生成'],
  ] as const) {
    const legacy = path.join(root, '.trae', 'rules', name);
    if (fs.existsSync(legacy) && fs.readFileSync(legacy, 'utf8').startsWith(prefix)) {
      return legacy;
    }
  }
  return null;
}

/** 将全局 + 项目 memory 渲染为 Trae 项目规则 Markdown */
export function renderTraeRules(memories: Memory[]): string {
  const globals = memories.filter((m) => m.scope === 'global');
  const projects = memories.filter((m) => m.scope === 'project');
  const lines: string[] = [
    '<!-- 本文件由 Flote 自动生成，请勿手改 -->',
    '',
    '# 共享记忆（Flote）',
    '',
  ];
  const formatEntry = (m: Memory): string => {
    const tags = m.tags.length ? ` (tags: ${m.tags.join(', ')})` : '';
    return `- [${m.id}] ${m.content.replace(/\s*\n+\s*/g, ' ').trim()}${tags}`;
  };
  if (memories.length === 0) {
    lines.push('（暂无记忆，用 flote add 添加）');
  } else {
    if (globals.length) {
      lines.push('## 全局记忆');
      for (const m of globals) lines.push(formatEntry(m));
      lines.push('');
    }
    if (projects.length) {
      const branch = projects[0].branch;
      lines.push(`## 项目记忆${branch ? `（分支: ${branch}）` : ''}`);
      for (const m of projects) lines.push(formatEntry(m));
      lines.push('');
    }
  }
  lines.push(...POLICY_LINES, '');
  lines.push('管理命令: flote list/add/search/edit/remove/handoff', '');
  return lines.join('\n');
}

export function writeTraeRules(root: string): string {
  const p = traeRulesPath(root);
  if (fs.existsSync(p) && !fs.readFileSync(p, 'utf8').startsWith('<!-- 本文件由 Flote 自动生成')) {
    throw new Error(`保留已有的自定义规则，请先检查 ${p}`);
  }
  const legacy = legacyRulesPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, renderTraeRules(listAllMemories()), 'utf8');
  if (legacy) fs.unlinkSync(legacy);
  return p;
}

/** 项目内已存在 Trae 规则文件时重新生成，保持同步；否则返回 null */
export function syncTraeRulesIfExists(root: string): string | null {
  if (!fs.existsSync(traeRulesPath(root)) && !legacyRulesPath(root)) return null;
  return writeTraeRules(root);
}

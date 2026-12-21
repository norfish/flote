import fs from 'node:fs';
import path from 'node:path';
import { globalHome, listAllMemories, type Memory } from './store.js';
import { parseSessionId, readStdinIfPiped } from './inject.js';

const DISTILL_REASON =
  '本会话还未沉淀记忆：请执行 `flote distill` 并按其指引完成沉淀（没有值得沉淀的内容就明确跳过），然后再结束当前回合。';

function formatExisting(m: Memory): string {
  const scope = m.scope === 'global' ? '全局' : `项目${m.branch ? `@${m.branch}` : ''}`;
  const tags = m.tags.length ? ` (tags: ${m.tags.join(', ')})` : '';
  return `- [${scope}] ${m.id}: ${m.content.replace(/\s*\n+\s*/g, ' ').trim()}${tags}`;
}

/** 构建沉淀指引：现有记忆列表 + 分步流程，供 Agent（或其 subagent）执行 */
export function buildDistillPrompt(memories: Memory[]): string {
  const lines: string[] = [
    '<flote-distill>',
    '# 会话记忆沉淀任务',
    '',
    '如你的 Agent 支持子代理（subagent），派一个子代理执行本流程，避免占用主上下文。',
    '',
    '## 现有记忆（用于去重）',
  ];
  if (memories.length) {
    for (const m of memories) lines.push(formatExisting(m));
  } else {
    lines.push('（暂无记忆）');
  }
  lines.push(
    '',
    '## 第一步：回顾本会话，提取候选',
    '只提取以下类型：',
    '1. 用户偏好/习惯（回复语言、风格、工作流）',
    '2. 项目或分支级决策及其原因（技术选型、方案权衡、约束条件）',
    '3. 排查得到的非显然结论（代码和文档里查不到的坑）',
    '4. 用户反复纠正你的点',
    '不要提取：一次性任务细节、代码结构、报错现场、可从代码/AGENTS.md/git 历史获得的信息。',
    '',
    '## 第二步：对照现有记忆逐条决定动作',
    '- 已被覆盖 → 跳过',
    '- 与某条相关但更准确/完整 → `flote edit <id> --content "..."`',
    '- 全新且值得保留 → `flote add [-g] [-t tags] "..."`（用户偏好类用 -g，项目/分支相关默认项目作用域）',
    '',
    '## 第三步：写入并汇报',
    '硬限制：每条 ≤500 字、项目每分支 ≤20 条、全局 ≤50 条、重复/包含关系会被拒绝（被拒时改用 edit 或放弃）。',
    '完成后用一两句话向用户汇报沉淀了什么；没有值得沉淀的内容就明确说明，不要硬凑。',
    '</flote-distill>',
  );
  return lines.join('\n');
}

function markerPath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(globalHome(), '.state', 'distilled', safe);
}

export function alreadyDistilled(sessionId: string): boolean {
  return fs.existsSync(markerPath(sessionId));
}

export function markDistilled(sessionId: string): void {
  const p = markerPath(sessionId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, new Date().toISOString(), 'utf8');
}

export interface DistillOptions {
  /** hook 调用方（claude | kimi）；缺省为普通模式，直接输出沉淀指引 */
  agent?: string;
  /** 测试用：直接提供 stdin 内容 */
  stdinData?: string;
}

/**
 * 普通模式：输出沉淀指引。
 * hook 模式（--agent claude|kimi，供 Stop hook 调用）：每个 session 只在第一次 Stop 时
 * 阻断并要求 Agent 先沉淀；之后放行。读不到 session_id 时 fail-open 直接放行。
 */
export async function runDistill(opts: DistillOptions): Promise<void> {
  if (opts.agent === 'claude' || opts.agent === 'kimi') {
    const raw = opts.stdinData !== undefined ? opts.stdinData : await readStdinIfPiped();
    const sessionId = parseSessionId(raw);
    if (!sessionId || alreadyDistilled(sessionId)) return;
    markDistilled(sessionId);
    if (opts.agent === 'claude') {
      // Claude Stop hook：stdout JSON 声明 block
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason: DISTILL_REASON })}\n`);
    } else {
      // Kimi Stop hook：stderr 给理由，exit code 2 表示阻断
      console.error(DISTILL_REASON);
      process.exitCode = 2;
    }
    return;
  }
  process.stdout.write(`${buildDistillPrompt(listAllMemories())}\n`);
}

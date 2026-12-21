import fs from 'node:fs';
import { Command, Option } from 'commander';
import {
  copyToClipboard,
  createHandoff,
  handoffFilePath,
  handoffUri,
  listHandoffs,
  pickupHandoff,
  removeHandoff,
  renderHandoffPrompt,
  renderShortHandoffPrompt,
  updateHandoff,
  type Handoff,
  type HandoffStatus,
} from '../handoff.js';

function output(data: unknown, json: boolean, format: () => string) {
  console.log(json ? JSON.stringify(data) : format());
}

function formatDate(iso: string): string {
  if (!iso) return '时间未知';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('sv-SE').slice(0, 16) : iso;
}

function splitList(val?: string): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function collect(value: string, prev: string[]): string[] {
  prev.push(value);
  return prev;
}

function readBodyFile(filePath: string): string {
  if (filePath === '-') return fs.readFileSync(0, 'utf8');
  return fs.readFileSync(filePath, 'utf8');
}

function formatSummaryLine(h: Handoff): string {
  const statusMark = h.status === 'open' ? 'open' : 'done';
  const route = h.fromAgent || h.toAgent ? `${h.fromAgent ?? '?'}→${h.toAgent ?? '*'}` : '跨Agent';
  const ws = h.workspace ?? '目录未知';
  const tags = h.tags.length ? `  [${h.tags.join(', ')}]` : '';
  const sessions = h.sourceSessions.length ? `  sessions:${h.sourceSessions.length}` : '';
  return [
    `${h.id}  (${statusMark})  ${formatDate(h.updated)}  ${route}${sessions}${tags}`,
    `  ${h.title}`,
    `  ${ws}${h.branch ? ` (${h.branch})` : ''}`,
  ].join('\n');
}

export function registerHandoff(program: Command): void {
  const root = program
    .command('handoff')
    .alias('ho')
    .description('跨 Agent、跨工作区的任务接力（Push 主动交棒 + Pull 甩链接直连）');

  root
    .command('create')
    .description('创建一份结构化接力棒，返回可跨 Agent 使用的短 ID 与 URI')
    .requiredOption('-t, --title <title>', '任务标题')
    .option('--from <agent>', '交出方 Agent（如 dsh / codex / doubao / claude）')
    .option('--to <agent>', '期望接收方 Agent（可选）')
    .option('-w, --workspace <path>', '工作区目录（默认当前项目根）')
    .option('--branch <name>', 'Git 分支（默认自动识别）')
    .option('-s, --session <ref>', '关联源会话（支持 codex://threads/...、dsh:... 等，可重复）', collect, [])
    .option('--parent <id>', '上一棒接力 ID（用于连续接力链）')
    .option('--tags <tags>', '标签，逗号分隔')
    .option('--goal <text>', '任务目标')
    .option('--progress <text>', '当前进度')
    .option('--decision <item>', '已确认结论（可重复）', collect, [])
    .option('--ruled-out <item>', '已排除方案/踩坑（可重复）', collect, [])
    .option('--file <path>', '涉及文件或关键路径（可重复）', collect, [])
    .option('--question <item>', '待确认问题（可重复）', collect, [])
    .option('--next <step>', '下一步行动（可重复）', collect, [])
    .option('--skill <name>', '建议加载的 Skill（可重复）', collect, [])
    .option('-b, --body <markdown>', '正文 Markdown（可与结构化选项混用）')
    .option('--body-file <path>', '从文件读取正文（- 表示 stdin）')
    .option('--copy', '创建后同时把接力提示词写入剪贴板')
    .option('--short', '与 --copy 配合，复制极简接力口令')
    .option('--json', '输出 JSON')
    .action((opts) => {
      const bodyFromFile = opts.bodyFile ? readBodyFile(opts.bodyFile) : undefined;
      const handoff = createHandoff({
        title: opts.title,
        fromAgent: opts.from,
        toAgent: opts.to,
        workspace: opts.workspace,
        branch: opts.branch,
        sourceSessions: opts.session,
        parentHandoff: opts.parent,
        tags: splitList(opts.tags),
        goal: opts.goal,
        progress: opts.progress,
        decisions: opts.decision,
        ruledOut: opts.ruledOut,
        files: opts.file,
        openQuestions: opts.question,
        nextSteps: opts.next,
        suggestedSkills: opts.skill,
        body: bodyFromFile ?? opts.body,
      });

      let copied: { ok: boolean; tool?: string; error?: string } | undefined;
      if (opts.copy) {
        const text = opts.short ? renderShortHandoffPrompt(handoff) : renderHandoffPrompt(handoff);
        copied = copyToClipboard(text);
      }

      const payload = {
        ...handoff,
        uri: handoffUri(handoff.id),
        path: handoffFilePath(handoff.id),
        shortPrompt: renderShortHandoffPrompt(handoff),
        ...(copied ? { copied } : {}),
      };

      output(payload, Boolean(opts.json), () => {
        const lines = [
          `已创建接力棒: ${handoff.id}`,
          `URI: ${handoffUri(handoff.id)}`,
          `文件: ${handoffFilePath(handoff.id)}`,
          `接棒命令: flote handoff show ${handoff.id}`,
          `一键复制: flote handoff copy ${handoff.id}`,
        ];
        if (copied) {
          lines.push(copied.ok ? `已写入剪贴板（${copied.tool}）` : `剪贴板写入失败：${copied.error}`);
        }
        return lines.join('\n');
      });
    });

  root
    .command('list')
    .description('列出接力棒（默认显示 open 进行中）')
    .option('-a, --all', '包含已完成的接力棒')
    .addOption(new Option('--status <status>', '按状态筛选').choices(['open', 'done', 'all']))
    .option('-w, --workspace <path>', '按工作区目录片段筛选，. 代表当前目录')
    .option('--agent <name>', '按交出方或接收方 Agent 筛选')
    .option('--tag <tag>', '按标签筛选')
    .option('-n, --limit <number>', '条数上限（1–100）', Number, 20)
    .option('--json', '输出 JSON')
    .action((opts) => {
      const status = (opts.status ?? (opts.all ? 'all' : 'open')) as HandoffStatus | 'all';
      const items = listHandoffs({
        status,
        workspace: opts.workspace,
        agent: opts.agent,
        tag: opts.tag,
        limit: opts.limit,
      });
      output(items, Boolean(opts.json), () =>
        items.length ? items.map(formatSummaryLine).join('\n\n') : '暂无匹配的接力棒',
      );
    });

  root
    .command('show [ref]')
    .description('查看接力棒或直接接力历史会话（支持 ho-xxx、flote://handoff/...、codex://threads/...、dsh:...、latest:codex）')
    .option('--max-chars <number>', '从原始会话组装接力上下文的字符预算', Number, 16000)
    .option('--refresh', '跳过索引缓存，直接从本地会话文件读取最新内容')
    .option('--short', '仅输出极简接力口令')
    .option('--json', '输出 JSON')
    .action(async (ref = 'latest', opts) => {
      const result = await pickupHandoff(ref, {
        maxChars: opts.maxChars,
        refresh: Boolean(opts.refresh),
      });
      output(result, Boolean(opts.json), () => (opts.short ? result.shortPrompt : result.prompt));
    });

  root
    .command('copy [ref]')
    .description('生成可直接粘贴到任意 Agent 的接力提示词并写入剪贴板（默认 latest）')
    .option('--short', '只复制极简接力口令（适合已接入 Flote MCP/CLI 的 Agent）')
    .option('--stdout', '仅打印到标准输出，不写入剪贴板')
    .option('--max-chars <number>', '从原始会话组装接力上下文的字符预算', Number, 16000)
    .option('--refresh', '直接从本地会话文件读取最新内容')
    .action(async (ref = 'latest', opts) => {
      const result = await pickupHandoff(ref, {
        maxChars: opts.maxChars,
        refresh: Boolean(opts.refresh),
      });
      const text = opts.short ? result.shortPrompt : result.prompt;
      if (opts.stdout) {
        process.stdout.write(`${text}\n`);
        return;
      }
      const res = copyToClipboard(text);
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      const title = result.kind === 'handoff' ? result.handoff.title : result.session.title;
      const mode = opts.short ? '极简口令' : '完整接力上下文';
      console.log(`已复制${mode}到剪贴板（${res.tool}，${text.length} 字符）：${result.uri}`);
      console.log(`  ${title || '（无标题）'}`);
    });

  root
    .command('update <id>')
    .description('更新接力棒进度、状态或追加关联会话')
    .option('-t, --title <title>', '更新标题')
    .addOption(new Option('--status <status>', '更新状态').choices(['open', 'done']))
    .option('--from <agent>', '更新交出方 Agent')
    .option('--to <agent>', '更新期望接收方 Agent')
    .option('-w, --workspace <path>', '更新工作区')
    .option('--branch <name>', '更新 Git 分支')
    .option('-b, --body <markdown>', '替换正文')
    .option('--body-file <path>', '从文件替换正文（- 表示 stdin）')
    .option('--append <markdown>', '在正文末尾追加一条带时间戳的续接进展')
    .option('--add-session <ref>', '追加关联源会话（可重复）', collect, [])
    .option('--tags <tags>', '替换标签（逗号分隔）')
    .option('--json', '输出 JSON')
    .action((id, opts) => {
      const bodyFromFile = opts.bodyFile ? readBodyFile(opts.bodyFile) : undefined;
      const updated = updateHandoff(id, {
        title: opts.title,
        status: opts.status,
        fromAgent: opts.from,
        toAgent: opts.to,
        workspace: opts.workspace,
        branch: opts.branch,
        body: bodyFromFile ?? opts.body,
        append: opts.append,
        addSessions: opts.addSession,
        tags: opts.tags !== undefined ? splitList(opts.tags) : undefined,
      });
      output(updated, Boolean(opts.json), () => `已更新接力棒: ${updated.id}（status: ${updated.status}）`);
    });

  root
    .command('done <id>')
    .description('标记接力棒已完成（并提示按需沉淀长期记忆）')
    .option('--note <text>', '可选收尾备注，会追加到接力正文')
    .option('--json', '输出 JSON')
    .action((id, opts) => {
      const updated = updateHandoff(id, {
        status: 'done',
        append: opts.note ? `收尾备注：${opts.note}` : undefined,
      });
      output(updated, Boolean(opts.json), () =>
        `已完成接力棒: ${updated.id}（${updated.title}）\n如有值得长期保留的结论，可运行 flote distill 沉淀到长期记忆。`,
      );
    });

  root
    .command('remove <id>')
    .description('删除一条接力棒')
    .action((id) => {
      const removed = removeHandoff(id);
      if (!removed) {
        console.error(`未找到接力棒: ${id}`);
        process.exitCode = 1;
        return;
      }
      console.log(`已删除接力棒: ${removed.id}`);
    });
}

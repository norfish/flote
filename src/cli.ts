#!/usr/bin/env node
import { Command } from 'commander';
import { cmdAdd, cmdEdit, cmdList, cmdRemove, cmdSearch } from './commands/memory.js';
import { cmdInit } from './commands/init.js';
import { cmdSetup } from './commands/setup.js';
import { registerSessions } from './commands/sessions.js';
import { registerHandoff } from './commands/handoff.js';
import { ensureAutoSync } from './sessions/auto.js';
import { runInject } from './inject.js';
import { runDistill } from './distill.js';
import { cmdDream, type DreamCommandOptions } from './dream.js';
import { VERSION } from './version.js';

const program = new Command();

program
  .name('flote')
  .description('Flote 为多个 AI Agent 提供本地共享记忆、历史会话检索与跨会话任务接力')
  .version(VERSION);

program
  .command('add')
  .description('新增一条记忆')
  .argument('<content...>', '记忆内容')
  .option('-g, --global', '写入全局作用域（默认项目作用域）')
  .option('-t, --tags <tags>', '标签，逗号分隔')
  .action(cmdAdd);

program
  .command('list')
  .description('列出记忆（默认项目 + 全局）')
  .option('-g, --global', '只列全局记忆')
  .option('-a, --all', '列出全部（默认行为）')
  .action(cmdList);

program
  .command('search')
  .description('搜索记忆（内容和 tags 子串匹配，大小写不敏感）')
  .argument('<query>', '搜索关键词')
  .option('-g, --global', '只搜全局记忆')
  .option('-a, --all', '搜索全部（默认行为）')
  .action(cmdSearch);

program
  .command('edit')
  .description('编辑一条记忆（无 --content 时打开 $EDITOR）')
  .argument('<id>', '记忆 id')
  .option('-g, --global', '只在全局作用域查找')
  .option('--content <content>', '直接替换正文内容')
  .action(cmdEdit);

program
  .command('remove')
  .description('删除一条记忆')
  .argument('<id>', '记忆 id')
  .option('-g, --global', '只在全局作用域查找')
  .action(cmdRemove);

program
  .command('inject')
  .description('输出格式化记忆上下文（供 Agent hook 调用）')
  .option('--agent <name>', '调用方 agent 名称')
  .option('--once', '每个 session_id 只注入一次')
  .action(async (opts: { agent?: string; once?: boolean }) => {
    await runInject(opts);
  });

program
  .command('distill')
  .description('输出会话记忆沉淀指引（供 Agent 执行）；--agent claude|kimi 时作为 Stop hook 运行（每 session 阻断一次）')
  .option('--agent <name>', 'hook 调用方 agent：claude | kimi')
  .action(async (opts: { agent?: string }) => {
    await runDistill(opts);
  });

program
  .command('dream')
  .description('定时记忆整理：回顾新会话 transcript，后台派生 trae-cli 批量沉淀并整理记忆')
  .option('--force', '忽略 24 小时间隔强制执行')
  .option('--install', '安装/更新 launchd 每日定时任务（仅 macOS）')
  .option('--at <HH:MM>', '定时任务执行时间，默认 21:47')
  .option('--uninstall', '卸载定时任务')
  .option('--status', '显示上次运行与定时任务状态')
  .action((opts: DreamCommandOptions) => {
    cmdDream(opts);
  });

program.command('init').description('在当前项目初始化记忆目录（git 仓库内按分支隔离）').action(cmdInit);

program
  .command('setup')
  .description('安装 Agent 的 hook/规则/Skill 配置（claude / kimi / trae / codex / dsh）')
  .argument('<agent>', 'claude | kimi | trae | codex | dsh')
  .action(cmdSetup);

program
  .command('mcp')
  .description('启动 stdio MCP server')
  .action(async () => {
    const { startMcpServer } = await import('./mcp.js');
    await startMcpServer();
  });

registerSessions(program);
registerHandoff(program);

program.hook('preAction', (_, command) => {
  // 控制、状态和手动同步不唤起自动进程。普通命令继续使用本地的已完成索引。
  if (command.parent?.name() === 'sessions' && ['auto', 'status', 'sync'].includes(command.name())) return;
  ensureAutoSync();
});

try {
  await program.parseAsync(process.argv);
} catch (error) {
  console.error(error instanceof Error ? error.message : '执行失败');
  process.exitCode = 1;
}

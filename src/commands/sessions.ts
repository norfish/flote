import { Command, Option } from 'commander';
import { AGENTS, type Agent, type Role, type SyncOptions } from '../sessions/model.js';
import { sync, withIndex } from '../sessions/api.js';
import { autoStatus, setAuto } from '../sessions/auto.js';
import { recent, search, show, status, type Filters, type Hit, type Summary } from '../sessions/query.js';

function output(data: unknown, json: boolean, format: () => string) {
  console.log(json ? JSON.stringify(data) : format());
}

function date(time: number | null) {
  return time == null ? '时间未知' : new Date(time).toLocaleString('sv-SE').slice(0, 16);
}

function heading(s: Summary): string {
  return [s.id, date(s.updated), s.workspace ?? '目录未知', s.count ? s.count + ' 条' : '仅标题'].join('  ') + '\n  ' + s.title;
}

function entry(h: Hit): string {
  if (h.role === 'title') return heading(h);
  const label = h.seq ? '#' + h.seq + ' ' + h.role : '标题';
  return heading(h) + '\n  ' + label + '  ' + h.excerpt;
}

function base(cmd: Command) {
  return cmd.option('--json', '输出 JSON');
}

function source(cmd: Command) {
  return base(cmd).addOption(new Option('-a, --agent <name>', '只选一个来源').choices(AGENTS));
}

function page(cmd: Command) {
  return cmd.option('-n, --limit <number>', '条数，1 至 100', Number, 10)
    .option('--offset <number>', '跳过条数', Number, 0);
}

function filter(cmd: Command) {
  return page(source(cmd))
    .option('-w, --workspace <path>', '按目录片段筛选，. 代表当前目录')
    .option('--since <YYYY-MM-DD>', '按会话最后消息的本地日期筛选，含当天')
    .option('--until <YYYY-MM-DD>', '截止本地日期，含当天');
}

export function registerSessions(program: Command): void {
  const root = program.command('sessions').description('跨 Agent、跨工作区检索本地历史会话');
  base(root.command('auto [action]').description('自动增量同步，on 开启、off 关闭、status 查看运行状态'))
    .action(async (action = 'status', opts) => {
      if (!['on', 'off', 'status'].includes(action)) throw new Error('请指定 on、off 或 status');
      const state = action === 'status' ? autoStatus() : await setAuto(action === 'on');
      output(state, opts.json, () => {
        if (!state.enabled) return '已关闭自动同步，现有索引保留';
        if (!state.running) return '自动同步已开启，当前未运行。下一次使用 Flote 时会恢复并补扫';
        const lines = ['自动同步运行中（PID ' + state.pid + '）'];
        for (const agent of AGENTS) {
          const check = state.checks[agent];
          const mode = agent === 'doubao' ? '每 ' + state.pollSeconds / 60 + ' 分钟检查列表' :
            state.modes?.[agent] === 'scan' ? '每 ' + state.fallbackSeconds + ' 秒补扫' : '监听文件变化';
          lines.push(agent + '  ' + mode + '  ' + (!check ? '等待首次扫描' : !check.finished ? '同步中' :
            date(check.finished) + '  ' + (check.error ?? '最近一次处理 ' + check.indexed + ' 个会话')));
        }
        return lines.join('\n');
      });
    });
  source(root.command('sync').description('增量索引会话，豆包需要本机 CLI 登录并联网'))
    .option('--force', '重新解析所有选中来源的会话')
    .option('--prune', '清理该来源列表中已不存在的索引记录，不修改原始会话')
    .action(async (opts: SyncOptions & { agent?: Agent; json: boolean }) => {
      const reports = await sync({ ...opts, progress: opts.json ? undefined : console.error });
      output(reports, opts.json, () => reports.map(r =>
        r.agent + '  发现 ' + r.found + '，本次索引 ' + r.indexed + '，未变 ' + r.skipped +
        '，空记录或子代理 ' + r.empty + '，清理 ' + r.removed + '，失败 ' + r.failed +
        (r.errors.length ? '\n  ' + r.errors.join('\n  ') : ''),
      ).join('\n'));
      if (reports.some(r => r.failed)) process.exitCode = 1;
    });
  filter(root.command('search <keywords...>').description('按关键词搜索，多个词须在同一会话中出现'))
    .addOption(new Option('--role <role>', '只查提问或回答').choices(['user', 'assistant']))
    .action(async (terms: string[], opts: Filters & { json: boolean; role?: Role }) => {
      const hits = await withIndex(db => search(db, terms.join(' '), opts));
      output(hits, opts.json, () => hits.length ? hits.map(entry).join('\n\n') : '未找到匹配会话');
    });
  filter(root.command('recent').description('最近的会话，豆包按来源列表顺序显示'))
    .action(async opts => {
      const rows = await withIndex(db => recent(db, opts));
      output(rows, opts.json, () => rows.length ? rows.map(heading).join('\n\n') : '暂无匹配会话');
    });
  page(base(root.command('show <id>').description('用完整来源 ID 分页查看脱敏后的对话')))
    .option('--around <seq>', '围绕消息序号展示上下文', Number)
    .action(async (id, opts) => {
      const value = await withIndex(db => show(db, id, opts));
      output(value, opts.json, () => [heading(value), ...value.messages.map(m =>
        '#' + m.seq + ' ' + m.role + (m.time ? '  ' + date(m.time) : '') + '\n' + m.body,
      )].join('\n\n'));
    });
  base(root.command('status').description('统计可检索会话、消息、目录和同步时间'))
    .action(async opts => {
      const rows = await withIndex(status);
      output(rows, opts.json, () => rows.map(r => [
        r.agent, r.sessions + ' 个会话' + (r.titleOnly ? '（其中 ' + r.titleOnly + ' 个仅标题）' : ''), r.messages + ' 条消息',
        r.agent === 'doubao' ? '目录未知' : r.workspaces + ' 个工作区',
        r.synced ? '上次同步 ' + date(r.synced) : '尚未完成同步',
      ].join('  ')).join('\n'));
    });
}

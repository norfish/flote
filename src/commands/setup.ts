import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeTraeRules } from '../trae-rules.js';

/** 新旧命令名都视为已安装，避免重复写入 hook */
function isInjectCommand(s: string): boolean {
  return s.includes('flote inject') || s.includes('mote inject') || s.includes('cross-memory inject');
}

function isDistillCommand(s: string): boolean {
  return s.includes('flote distill') || s.includes('mote distill');
}

function hookEntry(command: string) {
  return { matcher: '', hooks: [{ type: 'command', command }] };
}

/** 幂等确保 settings.hooks[event] 下存在匹配 command 的 hook；返回是否有改动 */
function ensureClaudeHook(
  settings: Record<string, unknown>,
  event: string,
  command: string,
  match: (s: string) => boolean,
): boolean {
  const hooks = (settings.hooks ??= {}) as Record<string, unknown>;
  const arr = (hooks[event] ??= []) as unknown[];
  const exists = arr.some(
    (e) =>
      Array.isArray((e as { hooks?: unknown[] })?.hooks) &&
      (e as { hooks: Array<{ command?: string }> }).hooks.some(
        (h) => typeof h?.command === 'string' && match(h.command),
      ),
  );
  if (exists) return false;
  arr.push(hookEntry(command));
  return true;
}

function setupClaude(): void {
  const claudeDir = path.join(process.cwd(), '.claude');
  const settingsPath = path.join(claudeDir, 'settings.json');
  let settings: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    } catch {
      console.error(`${settingsPath} 不是合法 JSON，请手动添加 hook：`);
      console.error(
        JSON.stringify(
          {
            hooks: {
              SessionStart: [hookEntry('flote inject --agent claude')],
              Stop: [hookEntry('flote distill --agent claude')],
            },
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }
  const addedInject = ensureClaudeHook(
    settings,
    'SessionStart',
    'flote inject --agent claude',
    isInjectCommand,
  );
  const addedDistill = ensureClaudeHook(
    settings,
    'Stop',
    'flote distill --agent claude',
    isDistillCommand,
  );
  if (!addedInject && !addedDistill) {
    console.log(`已存在 flote hook，无需修改: ${settingsPath}`);
    return;
  }
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  console.log(`已写入: ${settingsPath}`);
}

function setupKimi(): void {
  const configPath = path.join(os.homedir(), '.kimi-code', 'config.toml');
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const lines = existing.split('\n');
  const blocks: string[] = [];
  if (!lines.some((line) => isInjectCommand(line))) {
    blocks.push(
      ['[[hooks]]', 'event = "UserPromptSubmit"', 'command = "flote inject --agent kimi --once"'].join(
        '\n',
      ),
    );
  }
  if (!lines.some((line) => isDistillCommand(line))) {
    blocks.push(['[[hooks]]', 'event = "Stop"', 'command = "flote distill --agent kimi"'].join('\n'));
  }
  if (!blocks.length) {
    console.log(`已存在 flote hook，无需修改: ${configPath}`);
    return;
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.appendFileSync(configPath, `\n${blocks.join('\n\n')}\n`, 'utf8');
  console.log(`已追加: ${configPath}`);
}

function setupTrae(): void {
  const p = writeTraeRules(process.cwd());
  console.log(`已生成: ${p}`);
  console.log('Trae 会自动加载 .trae/rules 下的项目规则，记忆会随规则注入会话。');
  console.log('之后用 flote add/edit/remove 修改记忆时会自动重新生成该文件。');
  console.log('');
  console.log('如需通过 MCP 使用 Flote，请在 Trae 设置中添加以下配置');
  console.log(
    JSON.stringify(
      { mcpServers: { flote: { command: 'flote', args: ['mcp'] } } },
      null,
      2,
    ),
  );
}

const AGENTS_BEGIN = '<!-- flote:start -->';
const AGENTS_END = '<!-- flote:end -->';

export function buildManagedAgentsBlock(): string {
  return [
    AGENTS_BEGIN,
    '## 共享记忆与跨会话接力（Flote）',
    '',
    '- 会话开始时执行 `flote inject`，把输出的全局和当前分支项目记忆作为上下文遵循。',
    '- **跨会话 / 跨 Agent 接力（Handoff）**：',
    '  - 接棒：收到 `flote://handoff/<id>`、`codex://threads/<uuid>`、`dsh:<id>`、`doubao:<id>`、`latest:codex` 或用户说「接力 / handoff」时，优先调用 Flote MCP `get_handoff`（无 MCP 时执行 `flote handoff show <ref>`）读取上下文后再继续。',
    '  - 交棒：用户说「打个接力包 / handoff / 换会话或换 Agent 继续」时，优先调用 Flote MCP `create_handoff`（或 `flote handoff create`）沉淀目标、进展、已确认结论、踩坑/已排除方案、涉及文件与下一步，并输出 `flote://handoff/<id>` 与 `flote handoff copy <id>`。',
    '- **历史会话检索**：用户回顾过往讨论时，调用 Flote MCP `search_sessions` / `get_session`（或 `flote sessions search` / `show`）跨 Agent、跨工作区检索。',
    '- 会话中出现值得长期保留的信息时，严格按注入内容中的「记忆沉淀规则」使用 `flote add`（或 MCP `add_memory`）写入。仓库级约定维护在 `AGENTS.md` 中。',
    '- 用户表示任务完成、结束或收工时，先执行 `flote distill`，按其指引完成记忆沉淀，再收尾。',
    '',
    AGENTS_END,
  ].join('\n');
}

export function upsertManagedAgentsFile(agentsPath: string): void {
  const block = buildManagedAgentsBlock();
  const existing = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const pattern = /<!-- (flote|mote|cross-memory):start -->[\s\S]*?<!-- \1:end -->/;
  const next = pattern.test(existing)
    ? existing.replace(pattern, block)
    : `${existing.trimEnd()}${existing.trim() ? '\n\n' : ''}${block}\n`;
  fs.mkdirSync(path.dirname(agentsPath), { recursive: true });
  fs.writeFileSync(agentsPath, next, 'utf8');
}

export function buildHandoffSkillContent(): string {
  return [
    '---',
    'name: flote-handoff',
    'description: 跨 Agent（Codex / DeepSeek Harness / 豆包工作 / Claude Code / Trae）、跨工作区、跨会话的 Flote 任务接力技能。当用户说「接力」「handoff」「打个接力包」「换会话继续」「交棒」，或给出 flote://handoff/<id>、mote://handoff/<id>、codex://threads/<uuid>、dsh:<id>、doubao:<id> 链接要求接续上下文时使用。',
    '---',
    '',
    '# Flote 跨会话接力（Handoff）',
    '',
    'Flote 将任务接力棒保存在全局 `~/.flote/handoffs/`，同时对接三端历史会话索引 `~/.flote/sessions/index.sqlite`，支持**主动交棒（Push）**和**甩链接直连（Pull）**两种模式。',
    '',
    '## 一、接棒（Pick up / 继续别人的会话或接力棒）',
    '',
    '当用户提供任意接力引用或说「接力上次的 xxx」时：',
    '',
    '1. 优先调用 Flote MCP 工具 `get_handoff({ ref })`；若当前环境未挂 Flote MCP，则执行 `flote handoff show "<ref>"`。',
    '   - 支持的 `ref`：`ho-xxx`、`flote://handoff/<id>`、`latest`、`codex://threads/<uuid>`、`codex:<uuid>`、`dsh:<id>`、`session-<uuid>`、`doubao:<id>`、`latest:codex`、`latest:dsh`、`latest:doubao`。',
    '   - 若用户刚从另一个 Agent 切过来（1–10 秒内），传 `refresh: true`（或 `--refresh`）直接从本地最新文件读取。',
    '2. 若用户只给了关键词没给 ID，先调用 `list_handoffs`（或 `flote handoff list`）找活跃接力棒；没命中再调用 `search_sessions`（或 `flote sessions search "<关键词>"`）定位会话 ID 后再 `get_handoff`。',
    '3. 把取回的上下文当作**历史资料**，先核对当前磁盘文件、Git 分支与工作区状态，再向用户简要同步「已接上的上下文 + 接下来准备做什么」，直接进入推进。',
    '',
    '## 二、交棒（Create / 打包给新会话或其他 Agent）',
    '',
    '当用户说「打个接力包」「handoff 一下」「准备切到 Codex/DSH/豆包/新会话继续」时：',
    '',
    '1. 优先调用 Flote MCP 工具 `create_handoff`（无 MCP 时执行 `flote handoff create`），按高信噪比填写结构化字段：',
    '   - `title`：一句话任务标题',
    '   - `goal`：最终交付目标与验收标准',
    '   - `progress`：已完成到哪一步、当前卡点',
    '   - `decisions`：已确认的方案与结论（避免新会话反复讨论）',
    '   - `ruledOut`：已排除方案与踩过的坑（避免新会话重踩）',
    '   - `files`：涉及的关键文件绝对路径、仓库、分支、文档或 MR 链接（不要把整份文档/大段代码复制进正文）',
    '   - `openQuestions`：尚待确认的问题',
    '   - `nextSteps`：建议下一棒按顺序执行的具体动作',
    '   - `suggestedSkills`：建议下一棒优先加载的 Skill（如有）',
    '   - `fromAgent` / `toAgent` / `sourceSessions` / `parentHandoff` / `tags`',
    '2. **脱敏原则**：绝不写入明文 API Key、Token、Cookie、密码或个人敏感信息（Flote 会自动做规则脱敏，但撰写时仍应主动省略）。',
    '3. 交棒完成后，给用户清晰输出：',
    '   - 接力棒 ID 与 URI（`flote://handoff/<id>`）',
    '   - 适合直接发给已接入 Flote 的新会话的极简口令（`接力 flote://handoff/<id>`）',
    '   - 适合豆包桌面端/网页版等无 MCP 场景的一键复制命令（`flote handoff copy <id>`）',
    '',
    '## 三、续接更新与收尾',
    '',
    '- 中途推进一大步或再交下一棒时，调用 `update_handoff`（或 `flote handoff update <id> --append "..." --add-session ...`）更新同一条接力棒，或创建带 `parentHandoff` 的新一棒。',
    '- 任务彻底完成后，调用 `update_handoff({ id, status: "done" })`（或 `flote handoff done <id>`）归档，并按需运行 `flote distill` 把值得长期复用的结论沉淀为 Memory。',
    '',
  ].join('\n');
}

export function installSharedHandoffSkill(): string {
  const skillsRoot = path.join(os.homedir(), '.agents', 'skills');
  const skillPath = path.join(skillsRoot, 'flote-handoff', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, buildHandoffSkillContent(), 'utf8');
  // 清理旧版 mote-handoff 避免重复触发
  const legacyDir = path.join(skillsRoot, 'mote-handoff');
  if (fs.existsSync(legacyDir)) {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
  return skillPath;
}

/** Codex：项目 AGENTS.md 写入托管块（幂等替换），全局 config.toml 注册/升级 MCP server，并安装共享 handoff skill */
function setupCodex(): void {
  const agentsPath = path.join(process.cwd(), 'AGENTS.md');
  upsertManagedAgentsFile(agentsPath);
  console.log(`已写入: ${agentsPath}`);

  const configPath = path.join(os.homedir(), '.codex', 'config.toml');
  const mcpBlock = ['', '[mcp_servers.flote]', 'command = "flote"', 'args = ["mcp"]', ''].join('\n');
  const cfg = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const legacyHeader = /^([ \t]*\[mcp_servers\.)(?:mote|cross-memory)(?=\.|\])/gm;
  if (/^[ \t]*\[mcp_servers\.flote[.\]]/m.test(cfg)) {
    console.log(`已存在 MCP 配置，无需修改: ${configPath}`);
  } else if (legacyHeader.test(cfg)) {
    let upgraded = cfg.replace(legacyHeader, '$1flote');
    // 将旧段内的 command = "mote" 同步升级为 command = "flote"
    upgraded = upgraded.replace(
      /(\[mcp_servers\.flote\][^\[]*?command\s*=\s*")mote(")/m,
      '$1flote$2',
    );
    fs.writeFileSync(configPath, upgraded, 'utf8');
    console.log(`已将原 MCP 配置升级为 flote: ${configPath}`);
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.appendFileSync(configPath, mcpBlock, 'utf8');
    console.log(`已追加: ${configPath}`);
  }

  const skillPath = installSharedHandoffSkill();
  console.log(`已安装共享 Skill: ${skillPath}`);
}

/** DeepSeek Harness：全局 ~/.dsh/AGENTS.md 写入托管块，安装共享 handoff skill，并指引安装 DSH MCP bundle */
function setupDsh(): void {
  const agentsPath = path.join(os.homedir(), '.dsh', 'AGENTS.md');
  upsertManagedAgentsFile(agentsPath);
  console.log(`已写入全局规则: ${agentsPath}`);

  const skillPath = installSharedHandoffSkill();
  console.log(`已安装共享 Skill: ${skillPath}`);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const bundleDir = path.join(repoRoot, 'dsh-mcp-bundle');
  if (fs.existsSync(bundleDir)) {
    console.log('');
    console.log(`DSH MCP Bundle 目录: ${bundleDir}`);
    console.log('在 DeepSeek Harness 中通过 Plugins > Add plugin 安装该目录（或让 Agent 调用 plugin_manager install_bundle）即可启用 mcp__flote__* 原生工具。');
  }
}

export function cmdSetup(agent: string): void {
  switch (agent) {
    case 'claude':
      setupClaude();
      break;
    case 'kimi':
      setupKimi();
      break;
    case 'trae':
      setupTrae();
      break;
    case 'codex':
      setupCodex();
      break;
    case 'dsh':
      setupDsh();
      break;
    default:
      console.error(`未知 agent: ${agent}（支持 claude / kimi / trae / codex / dsh）`);
      process.exitCode = 1;
  }
}

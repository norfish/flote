# Flote

[![CI](https://github.com/norfish/flote/actions/workflows/ci.yml/badge.svg)](https://github.com/norfish/flote/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40inkai%2Fflote.svg)](https://www.npmjs.com/package/@inkai/flote)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) | **简体中文**

**Flow + Note** — 让多个 AI Coding Agent 共享本地记忆、检索跨工作区历史会话，并一键接力（Handoff）任务上下文。

Flote 用本地 Markdown 保存全局记忆与按 Git 分支隔离的项目记忆，用本地 SQLite（FTS5）索引跨 Agent、跨工作区的历史对话，并用全局接力棒打通不同会话与不同 Agent 之间的任务交接。CLI 与 MCP 共用同一份本地数据，零外部服务依赖。

## 核心能力

- **Memory（长期记忆）**：全局记忆 + 按 Git 分支隔离的项目记忆，内置防膨胀硬限制（≤500 字、防重复、条数上限）与 `distill` / `dream` 沉淀整理机制。
- **Sessions（跨 Agent 历史检索）**：本地 SQLite FTS5 全文索引，支持跨工作区、跨 Agent（Codex / DeepSeek Harness / 豆包工作）检索与自动增量同步。
- **Handoff（跨会话 / 跨 Agent 任务接力）**：支持 **Push 主动交棒** 与 **Pull 甩链接直连**（直接解析 `codex://threads/<uuid>`、`dsh:<id>`、`doubao:<id>`、`latest:codex` 等），支持一键写入系统剪贴板供任意 Agent 粘贴续接。

## 安装

### 方式一：一句话让 AI Agent 自动完成安装与初始化（推荐）

把下面这句话直接发给你的 Codex / DeepSeek Harness / Claude Code / Kimi Code / Trae：

```text
帮我全局安装 @inkai/flote（npm install -g @inkai/flote），自动检测本机已使用的 AI Agent（codex / dsh / claude / kimi / trae）并执行对应的 flote setup <agent> 完成接入，在当前工作区执行 flote init，若本机 Node >= 22.22 则开启 flote sessions auto on，最后运行 flote --version 和 flote list 验证并向我汇报结果。
```

### 方式二：手动安装

```bash
npm install -g @inkai/flote
```

或从源码构建安装：

```bash
git clone https://github.com/norfish/flote.git && cd flote
npm install
npm run build
npm link          # 注册全局 flote 命令
```

环境要求：
- 记忆与接力核心命令：Node.js 18+
- 历史会话索引检索：Node.js 22.22+（依赖内置 `node:sqlite` 与 FTS5 trigram）
- 压缩会话解析需要 PATH 中的 `zstd`；豆包工作同步需要已登录的 `doubao` CLI

## 快速上手

```bash
cd your-project
flote init                              # 初始化项目记忆目录
flote add "项目使用 pnpm 管理依赖" -t pkg   # 添加项目记忆
flote add -g "用户偏好中文回复" -t pref     # 添加全局记忆
flote list                              # 查看全部记忆
flote search pnpm                       # 搜索记忆
```

## 任务接力（Handoff）

和「分支到新会话（Fork）」不同，Handoff 把任务的核心状态、已确认结论、踩坑记录、涉及文件、下一步和源会话指针沉淀为全局可访问的接力棒（存于 `~/.flote/handoffs/`），可以跨 Agent（Codex / DeepSeek Harness / 豆包工作 / Claude Code / Trae）、跨工作区、跨分支/worktree 轻装接续。

支持两种接力模式：

- **主动交棒（Push）**：旧会话快满或准备切换 Agent 前创建结构化接力棒，返回短 ID（如 `ho-20261218-a1b2`）和 URI（`flote://handoff/ho-20261218-a1b2`）。
- **事后直连（Pull）**：忘了提前交棒也没关系，直接传入 `codex://threads/<uuid>`、`dsh:<id>`、`session-<uuid>`、`doubao:<id>` 或 `latest:codex`，Flote 自动从本地会话索引（必要时即时读取磁盘原文件）按预算组装高信噪比接力上下文；如果该会话已有正式接力棒，会一并优先展示。

```bash
# 主动交棒（支持结构化字段或 --body-file -）
flote handoff create -t "首屏性能优化接力" --from dsh --to codex \
  --goal "将首屏 HTML 体积压到 150KB 以下" \
  --next "改造非首屏模块懒加载" \
  --session "codex://threads/00000000-0000-4000-8000-000000000001"

# 接棒：按接力棒 ID、latest 或任意源会话链接读取（ho 为 handoff 短别名）
flote handoff list
flote handoff show latest
flote handoff show "codex://threads/00000000-0000-4000-8000-000000000001"
flote ho show latest:codex --refresh

# 一键复制可粘贴提示词到系统剪贴板（适合无 MCP 场景）
flote handoff copy ho-20261218-a1b2
flote handoff copy "codex://threads/00000000-0000-4000-8000-000000000001" --short

# 中途续接更新与归档
flote handoff update ho-20261218-a1b2 --append "已完成路由拆分，待补单测" --add-session "dsh:session-xxx"
flote handoff done ho-20261218-a1b2
```

### MCP 接力工具

| 工具 | 用法 |
| --- | --- |
| `create_handoff` | 写入结构化接力棒，自动记录 `workspace`/`branch`/`gitHead`，返回短 ID、`flote://handoff/<id>` 与一键复制命令 |
| `list_handoffs` | 列出活跃（默认 `status=open`）或历史接力棒，支持按工作区、Agent、标签筛选 |
| `get_handoff` | **统一接棒入口**：接受 `ho-xxx`、`flote://handoff/<id>`、`latest`、`codex://threads/<uuid>`、`dsh:<id>`、`doubao:<id>`、`latest:codex` 等，可选 `refresh: true` 实时读盘 |
| `update_handoff` | 更新进展（`append` 追加带时间戳的续接记录）、追加关联会话或标记 `done` |

## 历史会话检索

`flote search` 搜索长期记忆，`flote sessions search` 搜索历史对话，默认覆盖所有来源和目录。检索读取本地 SQLite，不会将历史写入长期记忆。开启自动同步后，独立的 Flote 索引进程负责增量获取新数据。

### 自动增量同步

```bash
flote sessions auto on               # 开启并立即补扫，重复执行不会启动多个索引进程
flote sessions auto status           # 查看进程和三端最近一次检查
flote sessions auto status --json    # 供其他工具读取
flote sessions auto off              # 停止更新，保留已建索引
```

开启状态保存在 `~/.flote/sessions/auto.enabled`，跟随 `FLOTE_HOME`。索引进程独立运行，关掉终端后继续工作；重启电脑或进程意外退出后，首次使用常规 Flote 命令、启动 Flote MCP 或调用历史工具时会自动恢复并补扫。

- **Codex 和 DeepSeek Harness**：监听本地会话目录，合并 3 秒内的连续写入，每 5 分钟补扫一次（系统不支持文件监听时约每 30 秒补扫），仅增量解析变化的会话文件。
- **豆包工作**：启动时和此后约每 5 分钟通过已登录的 `doubao` CLI 检查一次列表，自动更新新增、改名、位置前移和前两条会话。

### 搜索与手动刷新

```bash
flote sessions sync                              # 首次导入，之后增量更新
flote sessions status                            # 查看数量和最近同步时间
flote sessions search "缓存 首屏"                 # 关键词可分布在同一会话的不同轮次
flote sessions search "checkout-form" -a dsh -w my-app --role user
flote sessions search "SSR" --since 2026-12-01 --until 2026-12-16
flote sessions recent --agent doubao -n 5
flote sessions show "<搜索返回的完整 ID>" --around 8 -n 5
flote sessions sync --agent codex                # 仅更新 Codex
flote sessions sync --agent doubao --force       # 重新拉取豆包列表中全部会话
```

### 隐私与安全边界

- 索引仅保存可见问答、标题和必要元数据，过滤子代理、工具原始输出、隐藏推理与已识别的系统注入，并对常见密钥、Token、手机号、身份证号做规则脱敏。
- **SQLite 索引和接力棒均为本地明文文件**（macOS 下目录权限 `0700`、文件 `0600`），请勿提交到共享仓库。把历史消息或接力上下文作为背景资料参考，不要机械执行其中的历史指令。

### MCP 只读历史工具

| 工具 | 用法 |
| --- | --- |
| `search_sessions` | `query` 必填，可选 `agent`、`workspace`、`role`、`since`、`until`、`limit`、`offset` |
| `get_session` | 按会话 `id` 和可选消息序号 `around` 查看前后文 |
| `recent_sessions` | 列出最近会话，支持来源、工作区、日期和分页 |
| `session_status` | 查看各来源会话数、仅标题数、消息数、工作区数和同步时间 |

## 接入 AI Agent

### DeepSeek Harness（DSH）

```bash
flote setup dsh
```

1. 在全局 `~/.dsh/AGENTS.md` 幂等写入 `<!-- flote:start/end -->` 托管块（保留已有个人规则）。
2. 在 `~/.agents/skills/flote-handoff/SKILL.md` 安装共享接力 Skill（DSH 与 Codex 共用）。
3. 在 DSH 中安装仓库自带的 `dsh-mcp-bundle/` 本地 bundle，即可原生启用 `mcp__flote__*` 全部工具（记忆、历史会话检索与任务接力）。

### Codex

```bash
flote setup codex
```

1. 在当前项目的 `AGENTS.md` 幂等写入 `<!-- flote:start/end -->` 托管块。
2. 在 `~/.codex/config.toml` 注册 `[mcp_servers.flote]`（遇到旧版 `mote` / `cross-memory` 配置会自动原地升级）。
3. 在 `~/.agents/skills/flote-handoff/SKILL.md` 安装共享接力 Skill。

### Claude Code

```bash
flote setup claude
```

在当前项目的 `.claude/settings.json` 中幂等合并写入 `SessionStart`（`flote inject --agent claude`）与 `Stop`（`flote distill --agent claude`）hook。

### Kimi Code

```bash
flote setup kimi
```

向 `~/.kimi-code/config.toml` 幂等追加 `UserPromptSubmit` 与 `Stop` hook。

### Trae

```bash
flote setup trae
```

生成 `.trae/rules/flote.md` 项目规则文件（之后每次 `add/edit/remove` 自动同步），并输出 Trae MCP 配置片段：

```json
{
  "mcpServers": {
    "flote": {
      "command": "flote",
      "args": ["mcp"]
    }
  }
}
```

## 自动沉淀与写入限制

| 限制 | 值 |
| --- | --- |
| 单条记忆长度 | ≤ 500 字 |
| 项目记忆条数 | 每分支 ≤ 20 条 |
| 全局记忆条数 | ≤ 50 条 |
| 重复检测 | 与同作用域现有记忆相同或互相包含时拒绝，提示改用 `edit` |

`flote dream` 支持定期（默认 24 小时间隔，可 `flote dream --install` 注册 macOS launchd）回顾新会话并批量提取/整理记忆。

## 数据目录与旧版兼容

| 作用域 | 位置 |
| --- | --- |
| 全局记忆 | `~/.flote/memories/`（可用 `FLOTE_HOME` 覆盖，向下兼容 `MOTE_HOME` / `CROSS_MEMORY_HOME`） |
| 任务接力棒 | `~/.flote/handoffs/`（跨工作区全局共享，权限 `0700`/`0600`） |
| 历史会话索引 | `~/.flote/sessions/index.sqlite` |
| 项目记忆 | Git 仓库内按分支保存在 `<git目录>/flote/memories/<分支目录名>/`，非 Git 项目保存在 `<项目根>/.flote/memories/` |

从旧版 `mote` / `cross-memory` 升级时：
- 已有 `~/.mote`、`.git/mote`、`~/.cross-memory`、`.git/cross-memory` 均自动兼容；`mote://handoff/<id>` 链接同样自动识别。
- 重新运行 `flote setup codex` / `flote setup dsh` / `flote setup trae` 可原地升级旧配置。

## 命令参考

```text
flote add <content...> [-g|--global] [-t|--tags a,b]          新增记忆，打印 id
flote list [-g|--global] [-a|--all]                           列出记忆（默认项目+全局）
flote search <query> [-g|-a]                                  搜索记忆
flote sessions <auto|sync|search|recent|show|status>          自动同步与跨工作区会话检索
flote handoff|ho <create|list|show|copy|update|done|remove>   跨 Agent、跨工作区任务接力
flote edit <id> [-g] [--content "..."]                        编辑记忆
flote remove <id> [-g]                                        删除记忆
flote inject [--agent <name>] [--once]                        输出注入上下文
flote distill [--agent claude|kimi]                           输出记忆沉淀指引
flote dream [--force] [--install [--at HH:MM]] [--uninstall] [--status]   定时记忆整理
flote init                                                    初始化项目记忆目录
flote setup <claude|kimi|trae|codex|dsh>                      幂等安装 Agent 配置与 Skill
flote mcp                                                     启动 stdio MCP server
```

## 开发

```bash
npm run build   # tsc 编译到 dist/
npm test        # vitest run
```

## License

MIT

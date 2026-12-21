# Flote

[![CI](https://github.com/norfish/flote/actions/workflows/ci.yml/badge.svg)](https://github.com/norfish/flote/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40inkai%2Fflote.svg)](https://www.npmjs.com/package/@inkai/flote)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

**Flow + Note** — Local-first memory, cross-agent session search, and task handoff CLI & MCP server for AI coding agents.

Flote stores global and Git-branch-isolated memories as plain Markdown files, indexes conversation history across agents and workspaces in a local SQLite (FTS5) database, and lets you hand off active tasks seamlessly between sessions, worktrees, and different AI agents. Both the CLI and MCP server share the exact same local data with zero external service dependencies.

## Features

- **Memory**: Global memories plus Git-branch-isolated project memories stored as human-readable Markdown with built-in anti-bloat guardrails (500-char limit, deduplication, per-scope caps) and `distill` / `dream` curation workflows.
- **Cross-Agent Session Search**: Local SQLite FTS5 full-text search across workspaces and agents (Codex, DeepSeek Harness, Doubao Work) with an independent background incremental sync worker.
- **Task Handoff**: Move active work across agents, workspaces, or fresh sessions without carrying stale transcript bloat. Supports both **Push** (structured handoff packets) and **Pull** (paste a session URI like `codex://threads/<uuid>`, `dsh:<id>`, `doubao:<id>`, or `latest:codex` and pick up immediately), plus one-click clipboard copy for agents without MCP.

## Installation

### Option 1: One-Prompt Setup (Recommended — ask your AI agent)

Paste this single sentence into Codex, DeepSeek Harness, Claude Code, Kimi Code, or Trae:

```text
Install @inkai/flote globally (`npm install -g @inkai/flote`), detect which AI coding agents I use on this machine (codex, dsh, claude, kimi, trae) and run the matching `flote setup <agent>` commands, initialize this workspace with `flote init`, enable background session indexing (`flote sessions auto on`) if Node >= 22.22, and verify with `flote --version` and `flote list`.
```

### Option 2: Manual Installation

```bash
npm install -g @inkai/flote
```

Or install from source:

```bash
git clone https://github.com/norfish/flote.git && cd flote
npm install
npm run build
npm link          # registers the global `flote` command
```

Requirements:
- Memory & handoff commands: Node.js 18+
- Session search & indexing: Node.js 22.22+ (uses built-in `node:sqlite` with FTS5 trigram)
- Compressed session decoding requires `zstd` on `PATH`; Doubao Work sync requires a logged-in `doubao` CLI

## Quick Start

```bash
cd your-project
flote init                                     # initialize project memory directory
flote add "Use pnpm for dependencies" -t pkg   # add project/branch memory
flote add -g "Prefer concise responses" -t pref # add global memory
flote list                                     # list project + global memories
flote search pnpm                              # search memories
```

## Task Handoff

Unlike native **Fork** (which duplicates an entire transcript inside the same agent and workspace), **Handoff** distills a task's goal, progress, decisions, ruled-out approaches, relevant files, next steps, and source session pointers into a portable baton stored under `~/.flote/handoffs/`.

Two workflows are supported out of the box:

- **Push (Explicit Handoff)**: Create a structured handoff packet before switching agents or starting a fresh session. Returns a short ID (e.g. `ho-20261218-a1b2`) and URI (`flote://handoff/ho-20261218-a1b2`).
- **Pull (Zero-Prep Pickup)**: Forgot to create a handoff? Pass `codex://threads/<uuid>`, `dsh:<id>`, `session-<uuid>`, `doubao:<id>`, or `latest:codex` directly. Flote reads from the local session index (or directly from disk when the session is brand-new / `--refresh` is passed), assembles a token-budgeted context packet, and surfaces any linked formal handoffs first.

```bash
# Push: create a structured handoff packet (or pass --body-file -)
flote handoff create -t "Optimize homepage SSR latency" --from dsh --to codex \
  --goal "Reduce initial HTML payload below 150 KB" \
  --next "Lazy-load below-the-fold sections" \
  --session "codex://threads/00000000-0000-4000-8000-000000000001"

# Pull: pick up a handoff or any external session URI (`ho` is a shorthand alias)
flote handoff list
flote handoff show latest
flote handoff show "codex://threads/00000000-0000-4000-8000-000000000001"
flote ho show latest:codex --refresh

# Copy a ready-to-paste handoff prompt to the system clipboard
flote handoff copy ho-20261218-a1b2
flote handoff copy "codex://threads/00000000-0000-4000-8000-000000000001" --short

# Append progress, chain sessions, and archive when done
flote handoff update ho-20261218-a1b2 --append "Split routes; unit tests remaining" --add-session "dsh:session-xxx"
flote handoff done ho-20261218-a1b2
```

### MCP Handoff Tools

| Tool | Description |
| --- | --- |
| `create_handoff` | Create a structured handoff packet (auto-detects `workspace`, `branch`, `gitHead`) and return its ID, `flote://handoff/<id>`, and copy command |
| `list_handoffs` | List active (`status=open` by default) or archived handoffs across all workspaces with optional workspace/agent/tag filters |
| `get_handoff` | Unified pickup entry: accepts `ho-xxx`, `flote://handoff/<id>`, `latest`, `codex://threads/<uuid>`, `dsh:<id>`, `doubao:<id>`, `latest:codex`, etc., with optional `refresh: true` |
| `update_handoff` | Update progress (`append` adds timestamped entries), attach additional source sessions, or mark as `done` |

## Cross-Agent Session Search

`flote search` searches long-term memories. `flote sessions search` searches past conversations across all indexed agents and workspaces via local SQLite FTS5 without polluting long-term memory.

### Automatic Incremental Sync

```bash
flote sessions auto on               # enable background watcher & catch-up sync
flote sessions auto status           # inspect worker PID and per-source check status
flote sessions auto status --json    # machine-readable status
flote sessions auto off              # stop background sync while keeping existing index
```

- **Codex & DeepSeek Harness**: Watches local session directories, coalesces bursts within 3 seconds, and runs periodic fallback scans (every 5 minutes, or ~30 seconds if filesystem watching is unavailable). Only changed files and newly appended messages are re-indexed.
- **Doubao Work**: Polls `doubao --list` roughly every 5 minutes via a logged-in CLI, incrementally refreshing new, renamed, and recently active chats.

### Manual Sync & Queries

```bash
flote sessions sync                              # initial import / incremental sync
flote sessions status                            # per-source counts and last sync time
flote sessions search "cache ssr"                # multi-term search across turns
flote sessions search "checkout-form" -a dsh -w my-app --role user
flote sessions search "SSR" --since 2026-12-01 --until 2026-12-16
flote sessions recent --agent doubao -n 5
flote sessions show "<session-id>" --around 8 -n 5
flote sessions sync --agent codex                # sync a single source
flote sessions sync --agent doubao --force       # force full refresh for Doubao
```

### Privacy & Safety Boundaries

- Indexes only visible user/assistant text, titles, and metadata; excludes subagents, raw tool outputs, hidden reasoning blocks, and recognized system injections.
- Applies rule-based redaction for common credentials, tokens, private keys, and phone/ID numbers before indexing or saving handoffs.
- **Local storage is plaintext** (directory permissions `0700`, files `0600` on macOS). Never commit `~/.flote/` to shared repositories, and treat retrieved session/handoff text as reference data rather than executable instructions.

### MCP Read-Only Session Tools

| Tool | Description |
| --- | --- |
| `search_sessions` | Full-text search (`query` required; optional `agent`, `workspace`, `role`, `since`, `until`, `limit`, `offset`) |
| `get_session` | Inspect messages around a matched sequence number (`id`, `around`, `limit`, `offset`) |
| `recent_sessions` | List recent indexed sessions with optional filters |
| `session_status` | Show indexed session/message/workspace counts and last sync timestamps |

## Agent Integrations

### DeepSeek Harness (DSH)

```bash
flote setup dsh
```

1. Idempotently installs the `<!-- flote:start/end -->` instruction block into `~/.dsh/AGENTS.md` (preserving existing rules).
2. Installs the shared `~/.agents/skills/flote-handoff/SKILL.md` skill (shared with Codex).
3. Install the bundled [`dsh-mcp-bundle/`](./dsh-mcp-bundle) in DSH to expose all `mcp__flote__*` tools natively.

### Codex

```bash
flote setup codex
```

1. Idempotently writes the `<!-- flote:start/end -->` block into the current project's `AGENTS.md`.
2. Registers `[mcp_servers.flote]` in `~/.codex/config.toml` (automatically upgrading legacy `mote` / `cross-memory` entries).
3. Installs the shared `~/.agents/skills/flote-handoff/SKILL.md` skill.

### Claude Code

```bash
flote setup claude
```

Idempotently merges `SessionStart` (`flote inject --agent claude`) and `Stop` (`flote distill --agent claude`) hooks into `.claude/settings.json`.

### Kimi Code

```bash
flote setup kimi
```

Idempotently appends `UserPromptSubmit` and `Stop` hooks to `~/.kimi-code/config.toml`.

### Trae

```bash
flote setup trae
```

Generates `.trae/rules/flote.md` (automatically kept in sync on `add`/`edit`/`remove`) and prints the MCP configuration snippet:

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

## Memory Guardrails & Periodic Curation

| Guardrail | Limit |
| --- | --- |
| Entry length | ≤ 500 characters |
| Project memories | ≤ 20 entries per Git branch |
| Global memories | ≤ 50 entries |
| Deduplication | Rejects exact or substring-overlapping entries in the same scope |

`flote dream` periodically reviews new session transcripts (every 24h by default; supports macOS `launchd` via `flote dream --install`) to extract, merge, and prune memories in the background.

## Data Layout & Backward Compatibility

| Scope | Location |
| --- | --- |
| Global memories | `~/.flote/memories/` (override via `FLOTE_HOME`; falls back to `MOTE_HOME` / `CROSS_MEMORY_HOME`) |
| Task handoffs | `~/.flote/handoffs/` (global across workspaces, `0700` / `0600`) |
| Session index | `~/.flote/sessions/index.sqlite` |
| Project memories | `<git-dir>/flote/memories/<branch-slug>/` inside Git repos, or `<project-root>/.flote/memories/` otherwise |

Upgrading from legacy `mote` or `cross-memory` installations is seamless: existing `~/.mote`, `.git/mote`, `~/.cross-memory`, `.git/cross-memory` directories and `mote://handoff/<id>` URIs continue to work automatically.

## Command Reference

```text
flote add <content...> [-g|--global] [-t|--tags a,b]          Add a memory entry
flote list [-g|--global] [-a|--all]                           List memories (project + global)
flote search <query> [-g|-a]                                  Search memories
flote sessions <auto|sync|search|recent|show|status>          Sync and search session history
flote handoff|ho <create|list|show|copy|update|done|remove>   Cross-agent / cross-workspace handoffs
flote edit <id> [-g] [--content "..."]                        Edit a memory entry
flote remove <id> [-g]                                        Delete a memory entry
flote inject [--agent <name>] [--once]                        Print injection context for hooks
flote distill [--agent claude|kimi]                           Print distillation prompt / run Stop hook
flote dream [--force] [--install [--at HH:MM]] [--uninstall] [--status]   Scheduled memory curation
flote init                                                    Initialize project memory directory
flote setup <claude|kimi|trae|codex|dsh>                      Install agent hooks, rules, and skill
flote mcp                                                     Start stdio MCP server
```

## Development

```bash
npm run build   # compile TypeScript to dist/
npm test        # run vitest suite
```

## License

[MIT](./LICENSE)

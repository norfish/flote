# Flote MCP for DeepSeek Harness

Connects DeepSeek Harness to your local Flote stdio MCP server (`flote mcp`). Requires `flote` installed on `PATH` (e.g. via `npm link` or global npm install) with Node.js 22.22+ for session search.

## Exposed tools (`mcp__flote__*`)

- **Handoff（跨会话 / 跨 Agent 接力）**: `create_handoff`, `list_handoffs`, `get_handoff`, `update_handoff`
- **Sessions（跨工作区历史检索）**: `search_sessions`, `get_session`, `recent_sessions`, `session_status`
- **Memory（长期共享记忆）**: `list_memories`, `search_memories`, `add_memory`, `remove_memory`

## Data & lifecycle

- Reads and writes only local files under `~/.flote/` and project memory directories.
- Disabling or removing this bundle stops the stdio MCP process and removes `mcp__flote__*` tools.

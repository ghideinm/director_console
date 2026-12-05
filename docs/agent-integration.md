# 跨 Agent（MCP / 插件）接入指南

`director-console` 提供原生的 `stdio` MCP 服务（`director-console mcp`）与跨平台通用 Skill（[`skills/director-console/SKILL.md`](../skills/director-console/SKILL.md)），可在 Antigravity、Claude Code、Codex CLI、Claude Desktop 等支持 MCP / Agent Skills 的客户端中通用。

## 1. 构建并安装二进制

在仓库根目录执行：

```sh
cargo install --path .
```

确认 `director-console` 已加入 `PATH`（默认位于 `~/.cargo/bin/director-console`），并确认本机已安装 `ffprobe`。

> 若希望指定固定项目目录而非默认目录，可在各客户端配置的 `args` 中追加 `"--data-dir", "/你的/projects路径"`。
> 接入 MCP 时可同时运行 `director-console serve` 在浏览器中实时审片；双方共享同一个 SQLite 存储与 `revision` 并发锁。

## 2. 各客户端接入方式

### Antigravity

本仓库根目录已包含 [`plugin.json`](../plugin.json)、[`mcp_config.json`](../mcp_config.json) 和 [`skills/director-console/SKILL.md`](../skills/director-console/SKILL.md)，可直接作为本地插件安装，或在 `~/.gemini/config/mcp_config.json` 中手动添加：

```json
{
  "mcpServers": {
    "director-console": {
      "command": "director-console",
      "args": ["mcp", "--data-dir", "/path/to/projects"]
    }
  }
}
```

### Claude Code

本仓库已包含 [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json)、[`.mcp.json`](../.mcp.json) 与 `skills/`，可直接作为插件目录加载，或在项目/用户级 `.mcp.json` 中引用相同配置。

### Codex CLI

在 `~/.codex/config.toml` 中注册 MCP Server：

```toml
[mcp_servers.director-console]
command = "director-console"
args = ["mcp", "--data-dir", "/path/to/projects"]
```

并将 [`skills/director-console`](../skills/director-console) 软链或复制到 `~/.agents/skills/director-console`（或工作区 `.agents/skills/director-console`）：

```sh
mkdir -p ~/.agents/skills
ln -s /path/to/director-console/skills/director-console ~/.agents/skills/director-console
```

### Claude Desktop / 其他标准 MCP 客户端

```json
{
  "mcpServers": {
    "director-console": {
      "command": "director-console",
      "args": ["mcp", "--data-dir", "/path/to/projects"]
    }
  }
}
```

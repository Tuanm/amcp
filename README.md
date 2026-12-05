# amcp

amcp exposes any [ACP](https://agentclientprotocol.com) (Agent Client Protocol) agent as
[MCP](https://modelcontextprotocol.io) tools over stdio, so an MCP client can delegate work to it. It provides four
tools: `prompt` (run or continue a session; optionally async), `status` (poll an async job), `cancel` and `sessions`.
Single file, zero dependencies.

## Install

Build from source with [Bun](https://bun.sh) (compiles a standalone binary, no Bun needed on the target):

```sh
sh build.sh bun-darwin-arm64        # or bun-linux-x64; no argument builds both into dist/
cp dist/amcp-darwin-arm64 ~/.local/bin/amcp
amcp --help
```

## Usage

```
amcp [flags] -- <acp agent command> [args...]
```

| Flag | Meaning | Default |
|---|---|---|
| `--name <n>` | agent label (server info, tool descriptions) | `acp` |
| `--root <dir>` | allowed directory for fs access and session `cwd`; repeatable | cwd |
| `--fs` / `--fs-read-only` | advertise ACP file read/write (or read only), confined to `--root` | off |
| `--permissions <p>` | `allow`, `deny` or `ask-never` (read-only kinds allowed, rest rejected) | `allow` |
| `--model <id>` | default model for new sessions | agent default |
| `--env KEY=VALUE` | extra environment for the agent process; repeatable | none |
| `--timeout-s <n>` | default per-prompt timeout in seconds | 1500 |

## Client configuration

Examples use Antigravity (`agy acp`) as the ACP agent; Gemini CLI also speaks ACP (`gemini --experimental-acp`).
Replace the paths with your own. The server runs `amcp --name agy --root /path/to/project -- /path/to/agy acp`.

**Claude Code** ([docs](https://code.claude.com/docs/en/mcp)):

```sh
claude mcp add --transport stdio --scope project agy -- /path/to/amcp --name agy --root /path/to/project -- /path/to/agy acp
```

or in `.mcp.json`:

```json
{ "mcpServers": { "agy": { "command": "/path/to/amcp",
  "args": ["--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"] } } }
```

**Codex** (`~/.codex/config.toml`, [docs](https://developers.openai.com/codex/mcp)); or `codex mcp add agy -- /path/to/amcp ...`:

```toml
[mcp_servers.agy]
command = "/path/to/amcp"
args = ["--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"]
```

**OpenCode** (`opencode.json`, [docs](https://opencode.ai/docs/mcp-servers/)); `command` is one array, executable first:

```json
{ "mcp": { "servers": { "agy": { "type": "local",
  "command": ["/path/to/amcp", "--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"] } } } }
```

This is the current (V2) layout. OpenCode V1 put server names directly under `"mcp"` (no `"servers"` level).

**Pi** (`~/.pi/agent/mcp.json`, or `.pi/mcp.json` in a trusted project, [docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)); or `pi mcp add agy -- /path/to/amcp ...`:

```json
{ "mcpServers": { "agy": { "command": "/path/to/amcp",
  "args": ["--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"] } } }
```

**GitHub Copilot**:

- Copilot CLI, `~/.copilot/mcp-config.json` ([docs](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)):

  ```json
  { "mcpServers": { "agy": { "type": "local", "command": "/path/to/amcp", "tools": ["*"],
    "args": ["--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"] } } }
  ```

- VS Code: `.vscode/mcp.json` uses `"servers"` ([docs](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)).
  The docs now recommend the `mcpServers` format of a workspace `.mcp.json` or `~/.copilot/mcp-config.json` for Copilot.

  ```json
  { "servers": { "agy": { "type": "stdio", "command": "/path/to/amcp",
    "args": ["--name", "agy", "--root", "/path/to/project", "--", "/path/to/agy", "acp"] } } }
  ```

### Notes

- Use absolute paths for `amcp` and the agent: clients often start servers with a minimal `PATH`.
- Some clients start servers with a minimal or cleared environment. The agent usually needs `HOME` to find its login and
  config (`agy acp` fails with "$HOME is not defined" otherwise). Pass it on: `--env HOME=/home/you`
  (before the `--`).
- Sign in with the agent's own login in a terminal first; amcp never handles credentials.

## Security

- **fs confinement:** with `--fs`/`--fs-read-only`, ACP file requests must use absolute paths whose resolved location
  (symlinks followed) lies inside a `--root`. New session `cwd` values must be inside a root too. There is a small
  check-then-open race if a symlink is swapped concurrently.
- **Permissions:** `--permissions` decides every `session/request_permission` automatically; nothing is shown to a human.
  `allow` is the default; prefer `deny` or `ask-never` for untrusted prompts.
- **The agent runs its own tools** (shell, edits, network) under its own sandbox and permission model. amcp's
  confinement only covers what the agent asks amcp to do over ACP; it is not a sandbox for the agent itself.

## Development

```sh
bun test          # real-agent test is skipped unless AMCP_REAL=/path/to/agent is set
bun examples/smoke.ts <amcp binary> <agent binary> [model] [prompt]
```

## License

[MIT](LICENSE)

# DeepShell (`deesh`)

Native terminal UI for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness), built with TypeScript and [`vercel-labs/tui`](https://github.com/vercel-labs/tui). (`dsh-tui` remains available as a backwards-compatible CLI alias.)

## Features

- **Zero-drift `dsh` SDK protocol (`0.3.0-rc.4`)**: Speaks newline-delimited JSON-RPC 2.0 over `stdio` to `dsh --profile sdk`, pinned to `deepseek-ai/deepseek-harness` commit [`9e7a0955`](https://github.com/deepseek-ai/deepseek-harness/commit/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b).
- **Rich Markdown & Reasoning Transcript**: Renders assistant replies via `vercel-labs/tui`'s `createMarkdown` layout engine, with collapsible reasoning/thinking blocks and tool-call cards.
- **Interactive Tool Approval & User Question Modals**: Handles server-to-client `approval/request` (`allowed-once` / `rejected` / `cancelled`) and `user-question/ask` requests directly inside the TUI.
- **Built-in `--mock` Demo Mode**: Try the full TUI, tool cards, Markdown rendering, and interactive approval modals immediately without installing `dsh`.
- **Headless UI & Protocol Test Suite**: Verified with `node --test` and `vercel-labs/tui`'s `createTestApp`.

## Requirements

- **Node.js 24+** (native TypeScript execution via `node src/index.ts`).
- Optional: `dsh` installed on `PATH` (or passed via `--bin`) for live sessions.

> **Note on `npx tui build` (`scriptc`)**: DeepShell (`deesh`) spawns and drives the `dsh` subprocess over `node:child_process` and `node:stream` stdio pipes, which are outside `scriptc`'s current native compilation subset. Running directly on Node.js 24+ (`deesh`, `node bin/deesh.ts`, or `npm start`) is the primary execution path.

## Quickstart

```bash
git clone https://github.com/patcito/deepshell.git
cd deepshell
npm install
```

### Try immediately with `--mock`

```bash
npm run demo
# or:
deesh --mock
```

In `--mock` mode, include **`run`** or **`test`** in a prompt to trigger an interactive `approval/request` modal.

### Connect to a live `dsh` runtime

```bash
deesh
```

On startup (unless `--mock` or `--no-detach` / `--spawn` is passed), `deesh`:
1. **Attaches to (or auto-starts) a lightweight detached background daemon** over an owner-only Unix domain socket (`~/.dsh/run/deesh-daemon.sock`, `0600`) wrapping `dsh --profile sdk`:
   - Quitting `deesh` (`Ctrl+C` / `/quit`) **detaches cleanly** without killing `dsh` or cancelling in-flight turns — even when `dsh web` is not running.
   - Reattaching with `deesh -c` / `deesh resume` replays buffered events for active turns immediately.
   - If the background daemon cannot start, `deesh` falls back cleanly to direct `dsh --profile sdk` over stdio (`[sdk-stdio]`).
   - If an HTTP JSON-RPC bridge is reachable (or `--url` / `DSH_URL` is set), `deesh` attaches directly over HTTP (`[attached:<host:port>]`).
2. **Auto-discovers the `dsh` binary** in order: `--bin`, `DSH_BIN`, `PATH`, `~/.local/share/dsh/node_modules/.bin/dsh`, `~/.local/bin/dsh`, `/usr/local/bin/dsh`, `/opt/homebrew/bin/dsh`.

List/resume sessions or manage the background daemon from CLI:

```bash
deesh sessions            # or: deesh ls / deesh --list-sessions [--json]
deesh --continue          # or: deesh -c / deesh --latest / deesh resume
deesh resume <session-id> # or: deesh --session <session-id> --resume
deesh daemon status       # inspect running background daemon (--json supported)
deesh daemon stop         # stop the background daemon
```

### CLI Options

```
sessions | ls          List persisted sessions and exit
resume [session-id]    Resume latest session (or specific session-id)
daemon status|stop     Inspect or stop the detached background daemon
-c, --continue         Resume the most recently updated session
--latest               Alias for --continue
--list-sessions        List persisted sessions and exit
--json                 Output JSON (with sessions / ls / daemon status)
--mock                 Run with built-in mock dsh runtime (no dsh install required)
--url <url>            Attach to an HTTP JSON-RPC dsh bridge (or set DSH_URL)
--token <token>        Bearer token for --url authentication (or set DSH_TOKEN)
--no-detach, --spawn   Run dsh --profile sdk directly on stdio (skip background daemon)
--bin <path>           Path to dsh executable (or set DSH_BIN; auto-discovers ~/.local/share/dsh/...)
--profile <name>       dsh profile to boot (default: sdk)
--cwd <dir>            Working directory for the session (default: current directory)
--workspace <name|dir> Start in a registered workspace (by name, id, or path)
--provider <id>        LLM provider route (default: deepseek-account, or deepseek-official if DEEPSEEK_API_KEY is set)
--model <name>         Model id (default: deepseek-flash)
--session <id>         Explicit session id to use or resume
--resume               Call session/resume for --session before prompting
--dsh-home <dir>       Override DSH_HOME for the dsh subprocess
--patch <file>         Additional Cordis patch file (repeatable)
-h, --help             Show help
-v, --version          Show version
```

## Keybindings

| Key | Action |
| --- | --- |
| `Enter` | Send prompt or execute highlighted `/` autocomplete command |
| `Shift+Enter` | Insert newline in prompt input |
| `/` + `↑`/`↓`/`Tab`/`Enter` | Live slash-command autocomplete popup above the prompt |
| `↑` / `↓` | Walk backward/forward through prompt & command history (restores unsent draft) |
| `Ctrl+V` / Drag & Drop | Paste clipboard images, files, videos, PDFs (as attachment chips) or plain text |
| `Alt+M` | Cycle permission mode (`workspace-write` → `read-only` → `danger-full-access`) |
| `Ctrl+T` | Toggle reasoning/thinking blocks |
| `Ctrl+O` | Toggle tool-call cards |
| `y` / `n` / `c` / `Esc` | Allow once / Reject / Cancel in approval modal (or `↑`/`↓` + `Enter`) |
| `Esc` | Dismiss active modal, autocomplete popup, or below-prompt list drawer |
| `Tab` | Move focus between input and transcript scroll area (or complete `/` command) |
| `Ctrl+C` | Detach cleanly from the background daemon (leaving active turns running) and quit |

## Slash Commands

| Command | Description |
| --- | --- |
| `/help` | Show TUI & native `dsh` protocol commands |
| `/login [account\|api-key]` | Sign in with DeepSeek Account (Subscription / Google PKCE OAuth) or save a masked `DEEPSEEK_API_KEY` to `~/.dsh/.credentials.yaml` (`0600`) |
| `/mode [preset]` | Open mode picker or switch directly (`workspace-write`, `read-only`, `danger-full-access`, `plan`) |
| `/model [provider/model]` | Open model picker or switch live provider/model route |
| `/plugin [list\|install <pkg>]` | Manage plugins via `dsh`'s `plugin_manager` tool |
| `/mcp [list]` | Inspect MCP servers loaded from `~/.dsh` |
| `/new` | Start a new session |
| `/sessions` | Open searchable below-prompt sessions picker |
| `/workspace [add\|remove\|path]` | Open searchable below-prompt workspaces picker (`~/.dsh/storages/workspace.json`), switch, add, or remove |
| `/attach <path>` / `/detach` | Attach an image, video, PDF, or file to the next prompt / clear pending attachments |
| `/toggle-thinking` | Show or hide reasoning blocks |
| `/toggle-tools` | Show or hide tool-call cards |
| `/cwd [path]` | Show or update the session working directory via `session/working-directory/{get,set}` |
| `/clear` | Clear the local transcript viewport |
| `/quit` (`/exit`) | Shut down `dsh` and exit |

Native `dsh` protocol commands (`/permission <preset>`, `/plan [task]`, `/compact`, `/goal [objective]`) and side prompts like `/btw <question>` are forwarded directly to `dsh` via `session/query`.

## Terminal Status & Notifications (OSC 7501 + Kitty OSC 99 + OSC 9;4)

`deesh` sets `process.title = "deesh"` and emits standard terminal signals to TTY stdout (picked up automatically by Ghostty, Kitty, and compatible terminals):
- **OSC 7501**: Structured agent state (`idle`, `working`, `blocked` with `kind=permission|question`, `done`, `error`, `clear` on exit; `app=deesh`)
- **Kitty OSC 99**: Two-chunk desktop notifications (`title` + `body`, `o=unfocused`, `u=1` on completion, `u=2` on approval/question/error)
- **OSC 9;4**: Indeterminate progress while running, paused on approval, error on failure, cleared on completion/idle
- **OSC 0**: Live window title updates (`deesh — <activity>`)
- **Kitty keyboard protocol**: Negotiated automatically by `vercel-labs/tui` (`Shift+Enter`, `Shift+Tab`, etc.)

## Protocol Implementation (`deepseek-ai/deepseek-harness`)

Pinned to `deepseek-ai/deepseek-harness` commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` (`@deepseek-ai/dsh-sdk-protocol@0.3.0-rc.4`).

- **Transport**: Newline-delimited JSON-RPC 2.0 over `stdio` (`dsh --profile sdk`).
- **Client → Server Requests**:
  - `initialize` (with `approvalRequests: true`, `capabilities: { userQuestions: true }`)
  - `session/query`, `session/prompt`, `session/resume`, `session/wait`
  - `session/working-directory/get`, `session/working-directory/set`
  - `shutdown`
- **Server → Client Notifications**:
  - `session.event` (`turn/start`, `turn/end`, `step/start`, `step/end`, `user/message`, `assistant/message`, `tool/call`, `tool/result`, `command/run`, `command/done`, `session/title`, `working-directory/change`)
  - `session.status` (`idle` | `running`)
  - `session.query.completed`
  - `subagent.started`, `subagent.finished`
  - `user-question.cancelled`
- **Server → Client Interactive Requests**:
  - `approval/request` → `{ outcome: "allowed-once" | "rejected" | "cancelled" }`
  - `user-question/ask` → `{ answers: [...] } | { cancelled: true }`

## Architecture

```
src/
├── protocol/   # Exact JSON-RPC 2.0 line transport + dsh SDK wire types
├── client/     # Subprocess driver (`dsh --profile sdk`) + `--mock` demo client
├── state/      # Pure immutable TUI state reducer & slash command parser
├── ui/         # `vercel-labs/tui` immediate-mode view, modals, theme, and app runner
└── index.ts    # CLI argument parser and entrypoint
```

## Development & Tests

```bash
npm run typecheck   # tsc --noEmit
npm test            # node --test tests/*.test.ts
```

## License

MIT

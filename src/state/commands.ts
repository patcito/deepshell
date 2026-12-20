export interface SlashCommandDef {
  readonly name: string
  readonly usage?: string
  readonly description: string
  readonly category: "tui" | "dsh"
  /** Add a trailing space on Tab completion so the user can type arguments. */
  readonly expectsArgs?: boolean
  /** Require an argument before Enter submits (Enter completes with trailing space instead). */
  readonly requiresArgs?: boolean
}

/**
 * Single source of truth for all slash commands available in DeepShell (`deesh`).
 * Used by both `/help` and the `/` autocomplete popup so they never drift.
 */
export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    name: "/login",
    usage: "[account|api-key]",
    description: "Sign in with DeepSeek Account (OAuth) or API Key",
    category: "tui",
    expectsArgs: false,
  },
  {
    name: "/mode",
    usage: "[preset]",
    description: "Switch sandbox/permission or plan mode (Alt+M)",
    category: "tui",
    expectsArgs: false,
  },
  {
    name: "/model",
    usage: "[provider/model]",
    description: "Switch active provider/model route",
    category: "tui",
    expectsArgs: false,
  },
  {
    name: "/sessions",
    description: "Browse & switch sessions",
    category: "tui",
  },
  {
    name: "/workspace",
    usage: "[add|remove|path]",
    description: "List, switch, add, or remove workspaces",
    category: "tui",
    expectsArgs: true,
    requiresArgs: false,
  },
  {
    name: "/new",
    description: "Start a new session",
    category: "tui",
  },
  {
    name: "/plan",
    usage: "[task]",
    description: "Enter or toggle plan mode",
    category: "dsh",
    expectsArgs: true,
  },
  {
    name: "/permission",
    usage: "[read-only|workspace-write|danger-full-access]",
    description: "List or set sandbox & approval permission preset",
    category: "dsh",
    expectsArgs: true,
    requiresArgs: false,
  },
  {
    name: "/btw",
    usage: "<question>",
    description: "Ask a quick side question",
    category: "dsh",
    expectsArgs: true,
    requiresArgs: true,
  },
  {
    name: "/compact",
    description: "Compact conversation history",
    category: "dsh",
  },
  {
    name: "/goal",
    usage: "[objective]",
    description: "Start or manage an autonomous goal loop",
    category: "dsh",
    expectsArgs: true,
  },
  {
    name: "/plugin",
    usage: "[list|install|remove]",
    description: "List, install, or remove plugins via plugin_manager",
    category: "tui",
    expectsArgs: true,
  },
  {
    name: "/mcp",
    usage: "[list]",
    description: "Inspect configured MCP servers",
    category: "tui",
    expectsArgs: true,
  },
  {
    name: "/cwd",
    usage: "[path]",
    description: "Show or change session working directory",
    category: "tui",
    expectsArgs: true,
  },
  {
    name: "/attach",
    usage: "<path>",
    description: "Attach an image, video, PDF, or file to the next prompt",
    category: "tui",
    expectsArgs: true,
    requiresArgs: true,
  },
  {
    name: "/detach",
    description: "Clear pending attachments",
    category: "tui",
  },
  {
    name: "/toggle-thinking",
    description: "Show/hide reasoning blocks (Ctrl+T)",
    category: "tui",
  },
  {
    name: "/toggle-tools",
    description: "Expand/collapse tool call cards (Ctrl+O)",
    category: "tui",
  },
  {
    name: "/clear",
    description: "Clear visible transcript",
    category: "tui",
  },
  {
    name: "/stop",
    description: "Cancel / stop info",
    category: "tui",
  },
  {
    name: "/help",
    description: "Show all commands and keybindings",
    category: "tui",
  },
  {
    name: "/quit",
    description: "Shut down dsh and exit",
    category: "tui",
  },
]

/**
 * Filter slash commands for an in-progress single-line draft starting with `/`
 * and containing no whitespace yet (e.g. `/`, `/m`, `/log`).
 */
export function filterSlashCommands(draft: string): readonly SlashCommandDef[] {
  if (!draft.startsWith("/")) return []
  if (/\s/.test(draft)) return []
  const needle = draft.toLowerCase()
  if (needle === "/") return SLASH_COMMANDS
  const prefixMatches: SlashCommandDef[] = []
  const substringMatches: SlashCommandDef[] = []
  const bare = needle.slice(1)
  for (const cmd of SLASH_COMMANDS) {
    const lower = cmd.name.toLowerCase()
    if (lower.startsWith(needle)) {
      prefixMatches.push(cmd)
    } else if (lower.includes(bare)) {
      substringMatches.push(cmd)
    }
  }
  return [...prefixMatches, ...substringMatches]
}

/** Generate `/help` markdown directly from `SLASH_COMMANDS`. */
export function formatHelpMarkdown(): string {
  const formatLine = (cmd: SlashCommandDef): string =>
    `- \`${cmd.name}${cmd.usage ? ` ${cmd.usage}` : ""}\` — ${cmd.description}`

  const tuiCmds = SLASH_COMMANDS.filter((c) => c.category === "tui").map(formatLine)
  const dshCmds = SLASH_COMMANDS.filter((c) => c.category === "dsh").map(formatLine)

  return [
    "### TUI Commands",
    ...tuiCmds,
    "",
    "### Native `dsh` Protocol Commands (forwarded via `session/query`)",
    ...dshCmds,
  ].join("\n")
}

import type { HarnessDefinition } from "./types.js";

const ADAPTER = { package: "@agentclientprotocol/claude-agent-acp", version: "^0.60.0" } as const;

/**
 * Claude Code. Its ACP adapter (`@agentclientprotocol/claude-agent-acp`) serves many sessions from one process and
 * takes a folder, MCP servers, extra folders and settings per session; each session still runs its own Claude Code.
 * The range is acpx 0.12.1's own (`ACP_ADAPTER_PACKAGE_RANGES.claude`), the adapter every proxied session runs.
 *
 * Behind Arc's endpoint it speaks Anthropic Messages to the strict surface and reads the base URL and a bearer token
 * from its environment; it knows models by the Claude CLI's names (`opus`, `sonnet`, `haiku`), the catalogue's
 * `harnessNames["claude-cli"]`, while Arc's model control names them by `harnessNames.claude`. Its own model, and the
 * aliases it picks by itself for background work and subagents, are each read from a variable of their own.
 *
 * The hand-over goes into `_meta.systemPrompt` of `session/new`, which the adapter appends to Claude Code's own
 * (acpx sends it only when the command names `claude-agent-acp`). Read-only is its `plan` mode, a whole computer its
 * `bypassPermissions` mode; `folder` reach is its own sandbox, whose network goes only through a proxy, TCP only.
 * Its subprocess env scrub blanks a `${VAR}` in an MCP header whose name looks like a credential.
 */
export const CLAUDE_HARNESS = {
  id: "claude",
  displayName: "Claude Code",
  logo: "/claude-logo.png",
  setupSkill: "claude-code-setup",
  install: { npmPackage: "@anthropic-ai/claude-code", binary: "claude", binaryPaths: ["/usr/local/bin/claude"] },
  acp: {
    command: `npx -y ${ADAPTER.package}@${ADAPTER.version}`,
    adapter: ADAPTER,
  },
  login: { kind: "canonical-oauth", home: "~/.claude", stateFolder: "claude" },
  provider: "anthropic",
  endpoint: {
    surface: "anthropic",
    wire: "anthropic-messages",
    env: { baseUrl: "ANTHROPIC_BASE_URL", token: "ANTHROPIC_AUTH_TOKEN" }, // secret-scan-ok: variable names, no value
    models: { kind: "catalogue-names", arc: "claude", harness: "claude-cli" },
    slots: {
      main: "ANTHROPIC_MODEL",
      aliases: {
        opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
        sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
        haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      },
      smallFast: { env: "ANTHROPIC_SMALL_FAST_MODEL", alias: "haiku" },
    },
  },
  models: { control: "catalogue-name" },
  settings: { homeEnv: "CLAUDE_CONFIG_DIR", defaultHome: "~/.claude" },
  systemPrompt: { via: "acp-meta", field: "systemPrompt" },
  extraFolders: { via: "acp", field: "additionalDirectories" },
  reach: {
    readOnly: { via: "acp-mode", mode: "plan" },
    folder: { via: "claude-settings", path: "sandbox.enabled", value: true },
    computer: { via: "acp-mode", mode: "bypassPermissions" },
  },
  mcp: { arcMcp: true, quirks: ["scrubs-credential-env-names"] },
  skills: { user: "~/.claude/skills", project: ".claude/skills" },
  unverified: ["extraFolders", "reach.folder", "reach.computer", "reach.network"],
} as const satisfies HarnessDefinition;

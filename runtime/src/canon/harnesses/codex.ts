import type { HarnessDefinition } from "./types.js";

/**
 * The codex-acp version Arc runs for Codex, on every install.
 *
 * codex-acp embeds Codex, and the models it offers are that Codex's. 1.13.1 is the first release on Codex 0.156.1 (its
 * changelog: "update codex to 0.156.1", agentclientprotocol/codex-acp#541), and Codex rust-v0.156.1 is the first that
 * offers the GPT-6 line ("Add GPT-6 Sol and Luna to the model catalog", openai/codex#47405). acpx's own range (^1.1.5)
 * let npm exec keep whichever version its cache held first, which on a dev instance offered only older models (old tracker #852).
 * Raise it here, with the release that justifies it.
 */
export const CODEX_ACP_VERSION = "1.13.1";

/**
 * The id codex-acp gives its effort option. ACP names effort by its config option category, `thought_level`, and
 * codex-acp advertises its effort option as `reasoning_effort` in that category (src/ModelConfigOption.ts,
 * REASONING_EFFORT_CONFIG_ID, `createReasoningEffortConfigOption`: the model's supported efforts), answering any id it
 * does not know with JSON-RPC -32602 "Invalid params".
 */
export const CODEX_ACP_EFFORT_CONFIG_ID = "reasoning_effort";

const ADAPTER = { package: "@agentclientprotocol/codex-acp", version: CODEX_ACP_VERSION } as const;

/**
 * Codex. Behind Arc's endpoint it speaks the Responses API to the OpenAI surface; it reads a provider only from its
 * config file, so it gets a Codex home of Arc's (`CODEX_HOME`) naming the provider, and names models by the bare ids
 * the endpoint lists. Arc's model control sends bare ids with any old `[effort]` suffix taken off, and effort is a
 * config option of its own, `high` unless the session or its route names one.
 *
 * Verified on a test instance on 21 Nov 2026 (lane F, codex-acp 1.13.1 with its bundled Codex 0.156.1). One app-server holds
 * every session of an adapter, so its key, environment and instructions are the process's: the hand-over is
 * `developer_instructions` in the process's `CODEX_CONFIG`, fixed at a session's first start, and codex-acp ignores
 * every per-session field for it. Its modes are `read-only`, `agent` (workspace-write) and `agent-full-access`. Its own
 * sandbox (bubblewrap) cannot start in a tenant's container, so only `agent-full-access` runs commands there, with
 * network on; codex-acp turns network off in the other two whatever the config says, and its `read-only` only asks
 * before a write, so it has no read-only flag. Extra folders become writable roots. Under an approval policy of never
 * it runs an MCP tool only when approved by name, and it takes no MCP server over ACP. Approve-all must answer
 * `allow_once`: its `allow_always` writes a rule into the home every session shares.
 */
export const CODEX_HARNESS = {
  id: "codex",
  transportMode: "endpoint-routed",
  displayName: "Codex",
  description:
    "OpenAI's coding agent for the terminal. It can review uncommitted changes, a commit or a branch and report findings without touching your files. Arc cannot set it read-only.",
  logo: "/harness-logos/codex.svg",
  avatarTint: "#ECEDEE",
  setupSkill: "codex-setup",
  install: { npmPackage: "@openai/codex", binary: "codex", binaryPaths: ["/usr/local/bin/codex"] },
  acp: {
    command: `npx -y ${ADAPTER.package}@${ADAPTER.version}`,
    adapter: ADAPTER,
    linuxDefaultMode: "agent-full-access",
    process: "per-session",
    bundledCli: { version: "0.156.1", overrideEnv: "CODEX_PATH" },
    // A subagent's start is a tool call naming its collaboration tool, the brief in `rawInput.prompt` (live on a test instance,
    // 21 Nov 2026). No `subagentSessions`: codex-acp 1.13.1 has a `subagent_spawned` form, but with the capability
    // declared, Codex 0.156.1's multi-agent tools (v1) never announced the child, and its updates were held for an
    // announcement that never came, so the subagent's work vanished from the chat (live, 21 Nov). Without it they
    // reach the parent's session, as steps of the parent. A later item: every harness should work the same (Frank,
    // 21 Nov), so recheck with each codex-acp after 1.13.1 and set `subagentSessions` once it announces the child.
    subagentTools: { metaField: "codex.collaboration.tool", names: ["spawnAgent"] },
    // An MCP tool's call is titled `mcp.<server>.<tool>`, kind `execute` (Arc's transcripts of arc-reviewer, 23 to 30
    // Nov 2026), and Arc's MCP is listed as `player-one` (`ARC_MCP_SERVER_NAME`).
    memorySearchCall: {
      title: "mcp.player-one.context_search",
      seen: "codex-acp 1.13.1, Arc's transcripts, 30 Nov 2026",
    },
    // For the memory nudges (`acp/harness-nudge/`). codex-acp 1.13.1 sends `usage_update` with the last call's total
    // as `used` and the model's context window as `size`, and, with no ACP compaction capability declared (Arc
    // declares none), reports Codex's compaction as a tool call titled "Compact conversation", kind `think`
    // (`createContextCompactionStartUpdate`, its `dist/index.js`). Codex compacts on its own at the model's
    // `auto_compact_token_limit`, null in Codex 0.156.1's bundled model list, so at its default: 90% of the window, as
    // Codex's source sets it; read from the source, not confirmed in the 0.156.1 binary.
    capabilities: {
      contextFill: { reports: true, source: "usage_update used/size (last call's total)" },
      compaction: {
        onDemand: false,
        call: { title: "Compact conversation" },
        at: { fraction: 0.9 },
        seen: "codex-acp 1.13.1 dist and Codex 0.156.1 model list, 30 Nov 2026",
      },
    },
    verifiedWith: "codex-acp 1.13.1, Codex 0.156.1",
  },
  home: ".codex",
  login: { kind: "canonical-oauth", stateFolder: "codex", credentialFile: "auth.json" },
  provider: "openai-codex",
  fallbackProvider: "openai",
  routingProfile: "codex",
  // No `sessionId`: held to its account by its key alone (Frank, 24 Nov 2026, 00:28). Its thread id
  // (`prompt_cache_key`, `session-id`) holds across a resume, compaction and `spawn_agent`, but each title call is a new
  // thread with a new id, which key plus id would split onto an account of its own (the live check of 23 Nov 2026 on
  // Codex 0.156.1). If one is ever declared, it is `session-id`, never `thread-id`, which differs for each subagent.
  endpoint: { surface: "openai", wire: "responses", settingsProvider: "p1", models: { kind: "served-id" } },
  models: { control: { kind: "bare-without-effort" } },
  // Lane F saw low to ultra for GPT-6 on its own login, held mid-session; a served model's are its catalogue row's
  // (`agents/harnesses/codex-model-catalog.ts`). High, the platform's resting effort for autonomous work, unless the
  // chat, the agent or its route names one.
  effort: {
    via: "acp-option",
    id: CODEX_ACP_EFFORT_CONFIG_ID,
    levels: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
    throughEndpoint: true,
    default: "high",
  },
  settings: { homeEnv: "CODEX_HOME", configEnv: "CODEX_CONFIG" },
  systemPrompt: { via: "config", key: "developer_instructions" },
  systemPromptFirstStartOnly: true,
  instructionFile: "AGENTS.md",
  extraFolders: { via: "acp", field: "additionalDirectories" },
  reach: {
    folder: { via: "acp-mode", mode: "agent" },
    computer: { via: "acp-mode", mode: "agent-full-access" },
  },
  runsOn: ["linux", "macos"],
  // Its MCP servers stay in its own session: on a test instance on 22 Nov 2026 (lane L's live check, codex-acp 1.13.1 with
  // Codex 0.156.1 on a paired Linux computer) the bridge ran in the session Sidekick made for the adapter, in a process
  // group of its own, so Sidekick's relay takes connections from that session alone.
  mcp: {
    arcMcp: "stdio-bridge",
    transports: ["http"],
    overAcp: false,
    serversInSession: true,
    quirks: ["approves-tools-by-name"],
  },
  skills: { user: "~/.agents/skills", project: ".agents/skills" },
  reporting: {
    maker: "OpenAI",
    // "Codex periodically sends a small amount of anonymous usage and health data back to OpenAI"; config only, no
    // variable (learn.chatgpt.com config reference, read 25 Nov 2026). Written into the config Arc writes for it.
    off: { config: "[analytics] enabled = false and [feedback] enabled = false in config.toml" },
    alsoStops: "Also stops its /feedback command.",
    sources: ["https://learn.chatgpt.com/docs/config-file/config-reference"],
  },
  unverified: ["reach.folder"],
} as const satisfies HarnessDefinition;

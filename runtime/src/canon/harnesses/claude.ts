import type { HarnessDefinition } from "./types.js";

const ADAPTER = { package: "@agentclientprotocol/claude-agent-acp", version: "0.109.0" } as const;

/**
 * Claude Code. Its ACP adapter (`@agentclientprotocol/claude-agent-acp`) serves many sessions from one process and
 * takes a folder, MCP servers, extra folders and settings per session; each session still runs its own Claude Code.
 * Arc pins the adapter lane F verified, exactly.
 *
 * Behind Arc's endpoint it speaks Anthropic Messages to the strict surface and reads the base URL and a bearer token
 * from its environment; it knows models by the Claude CLI's names (`opus`, `sonnet`, `haiku`), the catalogue's
 * `harnessNames["claude-cli"]`, while Arc's model control names them by `harnessNames.claude`. Its own model, and the
 * aliases it picks by itself for background work and subagents, are each read from a variable of their own.
 *
 * Verified on a test instance on 21 Nov 2026 (lane F, claude-agent-acp 0.109.0 with its bundled Claude Code 2.1.328). One
 * adapter serves many sessions, each with its own Claude Code process, its own
 * environment and key (`_meta.claudeCode.options.env`, applied again at a load), folder and MCP list. The hand-over
 * goes into the spec's `systemPrompt` with `mode: "append"` (advertised as `sessionCapabilities.systemPrompt`; the
 * adapter's `_meta.systemPrompt` `{ append }` reaches it too), which keeps Claude Code's own prompt; it is fixed at
 * the session's first start. `plan` only asks before a write, so read-only
 * removes the writing tools (`disallowedTools`); `bypassPermissions` asks for nothing. Its initial mode `auto` denies
 * tools behind a custom base URL, so every session is set to `default`. It takes an MCP server over ACP. `folder` reach is
 * its own sandbox, whose network goes only through a proxy, TCP only (not yet seen through the adapter). Its
 * subprocess env scrub blanks a `${VAR}` in an MCP header whose name looks like a credential.
 */
export const CLAUDE_HARNESS = {
  id: "claude",
  transportMode: "endpoint-routed",
  displayName: "Claude Code",
  description:
    "Anthropic's coding agent. Plans changes across many files, runs commands and checks its own work, and can split a task across its own subagents. It can be set read-only.",
  logo: "/harness-logos/claude.svg",
  avatarTint: "#F6E7DF",
  setupSkill: "claude-code-setup",
  install: { npmPackage: "@anthropic-ai/claude-code", binary: "claude", binaryPaths: ["/usr/local/bin/claude"] },
  acp: {
    command: `npx -y ${ADAPTER.package}@${ADAPTER.version}`,
    adapter: ADAPTER,
    defaultMode: "default",
    process: "shared",
    sessionEnv: { via: "acp-meta", field: "claudeCode.options.env" },
    bundledCli: { version: "2.1.328", overrideEnv: "CLAUDE_CODE_EXECUTABLE" },
    // A subagent's report starts with a `<tools-used-before-summary>` block naming the tools it used, written for
    // Claude's own model (live on a test instance, 21 Nov 2026); the step's result leaves it out.
    subagentTools: {
      metaField: "claudeCode.toolName",
      names: ["Agent", "Task"],
      stripTags: ["tools-used-before-summary"],
    },
    subagentSessions: { form: "rfd", seen: "claude-agent-acp 0.109.0, live, 21 Nov 2026" },
    // A Bash step with `run_in_background: true` and a Monitor step keep running after the step returns, and report
    // back as a turn Claude Code starts itself; both die with its process (Arc's transcript on mai, 24 Nov 2026).
    backgroundWork: { inputFlag: "run_in_background", titles: ["Monitor"] },
    // An MCP tool's call is titled by its tool name (claude-agent-acp 0.109.0, `GenericReporter`), Claude Code's
    // `mcp__<server>__<tool>`, and Arc's MCP is listed as `player-one` (`ARC_MCP_SERVER_NAME`).
    memorySearchCall: {
      title: "mcp__player-one__context_search",
      seen: "claude-agent-acp 0.109.0 source, 28 Nov 2026",
    },
    // claude-agent-acp pushes a steered message at priority `now` (`acp-agent.js`, `_session/steering`), which stops
    // the running generation: a Bash step moves to the background, and an MCP call is answered with Claude Code's
    // interrupt words, which are its user-refusal words (Ops' worker on 25 Nov 2026, 10:36 UTC, read them as a stop).
    steerCutsToolCalls: {
      stoppedWith:
        "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.",
      seen: "claude-agent-acp 0.109.0, Claude Code 2.1.328, live, 25 Nov 2026",
    },
    // A turn Claude Code starts itself ends at its result's usage, which alone carries a cost; the result's origin
    // (a peer session's message, a task's notification) rides that update (claude-agent-acp 0.109.0, `acp-agent.js`).
    ownTurns: { endsOn: "usage-with-cost", originMeta: "_claude/origin" },
    // claude-agent-acp 0.109.0 carries the account's rate-limit record on the next `usage_update` and on a failed
    // prompt's error data, and names a failure's kind in `errorKind` (`acp-agent.ts`, `result-end.ts`; read from its
    // source, not yet seen live).
    notices: {
      limitRecord: { metaKey: "_claude/rateLimit", failureDataKey: "rateLimit" },
      failureKind: { field: "errorKind", kinds: { rate_limit: "rate-limit" } },
    },
    // For the memory nudges (`acp/harness-nudge/`). claude-agent-acp 0.109.0 sends `usage_update { used, size }`
    // (`v1/acp-agent.js`) and reports a compaction as a tool call titled "Compact conversation", kind `think`
    // (`tool-calls/reporters/compaction.js`), which Arc's transcripts hold (25 Nov 2026, 23:53 UTC). Claude Code
    // compacts on its own about 33k short of its window (about 967k on a 1M window: its model-config docs, and seen on
    // mai 25 to 27 Nov 2026); `/compact` as a prompt compacts on demand.
    capabilities: {
      contextFill: { reports: true, source: "usage_update used/size" },
      compaction: {
        onDemand: true,
        call: { title: "Compact conversation" },
        at: { reserveTokens: 33_000 },
        seen: "claude-agent-acp 0.109.0 source and Arc's transcripts, 30 Nov 2026",
      },
    },
    verifiedWith: "claude-agent-acp 0.109.0, Claude Code 2.1.328",
  },
  home: ".claude",
  login: { kind: "canonical-oauth", stateFolder: "claude", credentialFile: ".credentials.json" },
  provider: "anthropic",
  routingProfile: "claude-code",
  endpoint: {
    surface: "anthropic",
    wire: "anthropic-messages",
    env: { baseUrl: "ANTHROPIC_BASE_URL", token: "ANTHROPIC_AUTH_TOKEN" }, // secret-scan-ok: variable names, no value
    models: { kind: "catalogue-names", key: "claude-cli" },
    slots: {
      main: "ANTHROPIC_MODEL",
      // A fresh session Arc sets no model on reports `default` (claude-agent-acp 0.109.0, `DEFAULT_MODEL_ID`), which
      // behind the endpoint runs `ANTHROPIC_MODEL`; a resumed one reports its transcript's model id instead. Read as
      // Sonnet, it put Sonnet on two Opus sessions' records for 37 minutes on mai (A-1125-17, 25 Nov 2026).
      mainAlias: "default",
      aliases: {
        opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
        sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
        haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        // Read by claude-agent-acp 0.109.0's bundled Claude Code for its own `fable` name (probed against a local
        // stand-in, 22 Dec 2026). The catalogue names a row `fable` only for builds that set it (`claude-code-fable-name`).
        fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
      },
      // With no served row named `fable` (a Player One Provider session, whose Fable 5.2 row has no Claude names, or a
      // build reading a catalogue that names none), Claude Code asks for its own `claude-fable-5-2`, as it did before
      // Arc set the variable, rather than for the session's model.
      unsetWhenUnnamed: ["fable"],
      smallFast: { env: "ANTHROPIC_SMALL_FAST_MODEL", alias: "haiku" },
    },
    // A model it does not know (a GPT one through `/proxy/anthropic-any`) is described to it in its model picker
    // settings with `behavesAs`, else it uses its unknown-model prompt profile, and its window is read from this
    // variable, else it assumes 200k (`docs/technical/reference/llm-endpoint.md`).
    foreignModels: { windowEnv: "CLAUDE_CODE_MAX_CONTEXT_TOKENS", behavesAsAlias: "sonnet" },
    // Its session id, which is the ACP session's: the same across a resume, `/compact` and auto-compact, and sent by
    // its Agent subagents and title calls too, with the subagent's own `x-claude-code-agent-id` beside it (the live
    // check of 23 Nov 2026 on Claude Code 2.1.328, fold:div-example-runtime `inbox/2026-11-23-harness-session-ids-live-check.md`).
    sessionId: [
      { from: "body-json", field: ["metadata", "user_id"], key: "session_id" },
      { from: "header", name: "x-claude-code-session-id" },
    ],
    changesAccount: {
      seen: "the endpoint's own move at a usage limit, which a session stays on (`pool.strict.test.ts`)",
    },
  },
  models: { control: { kind: "catalogue-name", key: "claude" } },
  // Its `effort` option, in the `thought_level` category, offers the levels the session's model supports, and
  // `default` (claude-agent-acp 0.109.0, `dist/session-effort.js` `buildEffortConfigOption`); lane F saw these for
  // Opus, and each held mid-session on the next prompt. A load puts it back to its default, and Arc sets it again.
  effort: { via: "acp-option", id: "effort", levels: ["low", "medium", "high", "xhigh", "max"], throughEndpoint: true },
  settings: { homeEnv: "CLAUDE_CONFIG_DIR" },
  systemPrompt: { via: "acp", field: "systemPrompt" },
  systemPromptFirstStartOnly: true,
  instructionFile: "CLAUDE.md",
  extraFolders: { via: "acp", field: "additionalDirectories" },
  reach: {
    readOnly: {
      via: "acp-meta",
      field: "claudeCode.options.disallowedTools",
      value: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash"],
    },
    folder: { via: "claude-settings", path: "sandbox.enabled", value: true },
    computer: { via: "acp-mode", mode: "bypassPermissions" },
  },
  runsOn: ["linux", "macos"],
  mcp: { arcMcp: "over-acp", transports: ["http", "sse"], overAcp: true, quirks: ["scrubs-credential-env-names"] },
  skills: { user: "~/.claude/skills", project: ".claude/skills" },
  /**
   * Arc's MCP reaches Claude Code over ACP, which the adapter serves to the CLI as an MCP 2026-07-28 HTTP endpoint that
   * takes no `initialize` (the ACP SDK's `McpOverAcpHttpBridge`). Claude Code opens an HTTP server with `server/discover`
   * unless its cached `tengu_mcp_protocol_negotiation_http` flag is false, and then sends a legacy `initialize`, which
   * the endpoint answers 400 ("player-one failed to start … CLIENT_HTTP_NOT_IMPLEMENTED", a dev instance, 21 Nov 2026: the gateway
   * user's own `~/.claude.json` held that flag false; a test instance's held no flags). `auto` makes it negotiate whatever its
   * flags say (Claude Code 2.1.328: `MCP_PROTOCOL_NEGOTIATION` is `legacy` or `auto`).
   */
  spawnEnv: { MCP_PROTOCOL_NEGOTIATION: "auto" },
  reporting: {
    maker: "Anthropic",
    // Claude Code's operational telemetry (usage metrics to Anthropic and Datadog, error reports, `/feedback` uploads,
    // the session survey): each documented switch, and the umbrella one (code.claude.com/docs/en/data-usage and
    // /env-vars, read 25 Nov 2026). "Metrics never include your code, prompts, or file paths."
    off: {
      env: {
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_FEEDBACK_COMMAND: "1",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DO_NOT_TRACK: "1",
      },
    },
    alsoStops:
      "Also stops its auto-update and release notes, the /feedback, /bug and /share commands, the session survey, and its feature flags (Remote Control, /restart, /import).",
    note: "Its error reports go out only on a direct Pro, Max or Ultra sign-in.",
    sources: ["https://code.claude.com/docs/en/data-usage", "https://code.claude.com/docs/en/env-vars"],
  },
  connectors: {
    service: "claude.ai",
    off: { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } },
    source: "https://code.claude.com/docs/en/env-vars",
  },
  unverified: ["reach.folder", "reach.network", "acp.notices"],
} as const satisfies HarnessDefinition;

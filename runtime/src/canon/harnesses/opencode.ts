import type { HarnessDefinition } from "./types.js";

/**
 * OpenCode. It has no provider of its own: it runs on whatever accounts it is given. Behind Arc's endpoint it speaks
 * chat completions to the OpenAI surface from a config of Arc's carried inline in `OPENCODE_CONFIG_CONTENT`, the
 * source it reads last, naming one provider (`arc`) and the models the endpoint serves by `arc/<provider>/<model>`.
 * Arc's MCP reaches a session as Arc's stdio bridge in its `session/new`, which its adapter turns into a `local` MCP
 * server (`{ type: "local", command: [command, ...args], environment }`, read in its 1.19.6 binary), on this
 * installation and on a paired computer alike; no credential reaches it.
 *
 * Verified on a test instance on 21 Nov 2026 (lane F, OpenCode 1.19.6). One `opencode acp` process serves every session, with
 * its key, environment and settings the process's. It ignores the ACP fields for a system prompt; it reads
 * `AGENTS.md` from the session's working folder, and an agent in its settings whose prompt replaces its base prompt
 * can be chosen as a session's mode. Its modes are its agents: `build` asks for nothing, `plan` refuses a write
 * without asking. `opencode acp` also serves its HTTP API on 127.0.0.1 (4096 and up), which answers anyone on the
 * machine unless `OPENCODE_SERVER_PASSWORD` is set (seen on a test instance, 21 Nov 2026: `/config`, `/session` and `/mcp`
 * answered 200 without one); with it, ACP sessions still open and the port answers 401 without the password. It takes no extra folders and no MCP server over ACP; it takes HTTP and SSE servers in
 * `session/new` (advertised; only stdio ones were run end to end). Through Arc's endpoint on Claude Haiku its
 * calls failed with a 502 (it sends `max_tokens: 32000` and `tool_choice: "auto"`), the likely cause unconfirmed.
 */
export const OPENCODE_HARNESS = {
  id: "opencode",
  transportMode: "endpoint-routed",
  displayName: "OpenCode",
  description:
    "An open-source coding agent with a terminal, desktop and web interface, extended with plugins and MCP servers. Its plan mode only partly keeps it read-only.",
  setupSkill: "opencode-setup",
  install: { npmPackage: "opencode-ai", binary: "opencode", binaryPaths: ["/usr/local/bin/opencode"] },
  acp: {
    command: "npx -y opencode-ai acp",
    process: "per-session",
    serverPasswordEnv: "OPENCODE_SERVER_PASSWORD",
    verifiedWith: "OpenCode 1.19.6",
  },
  home: ".config/opencode",
  login: { kind: "native-login" },
  routingProfile: "opencode",
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: true },
    // Its `x-session-id` header is the ACP session id (`ses_…`, also sent as `x-opencode-session-id` and
    // `x-session-affinity`): the same across a resume, its title call and its compaction (round 2 of the live check,
    // 24 Nov 2026, OpenCode 1.19.6, fold:div-example-runtime `inbox/2026-11-24-harness-session-ids-round-2.md`).
    sessionId: [{ from: "header", name: "x-session-id" }],
  },
  models: { control: { kind: "bare" } },
  // Its `effort` option (`thought_level`) offers the session model's variants, and `default`, only for a model that
  // has any (OpenCode 1.19.6's built-in ACP agent, read from its binary). So no level is known before a session lists
  // them, and Arc's config for its endpoint gives its models no variants yet.
  effort: { via: "acp-option", id: "effort", levels: [], throughEndpoint: false },
  settings: { contentEnv: "OPENCODE_CONFIG_CONTENT" },
  systemPrompt: { via: "first-prompt" },
  instructionFile: "AGENTS.md",
  reach: {
    readOnly: { via: "acp-mode", mode: "plan" },
    computer: { via: "acp-mode", mode: "build" },
  },
  runsOn: ["linux", "macos"],
  mcp: { arcMcp: "stdio-bridge", transports: ["http", "sse"], overAcp: false, quirks: [] },
  reporting: {
    maker: "OpenCode",
    // No usage telemetry in its docs or source; session sharing and its update check are its own settings (opencode.ai
    // config, read 25 Nov 2026).
    none: "OpenCode sends no usage reports of its own.",
    sources: ["https://opencode.ai/docs/config/"],
  },
  unverified: ["mcp", "skills"],
} as const satisfies HarnessDefinition;

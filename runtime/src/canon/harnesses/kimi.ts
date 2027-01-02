import type { HarnessDefinition } from "./types.js";

/**
 * Kimi Code. Its own login is Kimi Code's membership (provider `kimi`), kept in its own home (`~/.kimi-code`). Behind
 * Arc's endpoint it speaks chat completions to the OpenAI surface from a Kimi home of Arc's (`KIMI_CODE_HOME`), which
 * lists only the models the endpoint serves from the session model's provider, by their qualified ids. Arc's MCP
 * reaches a session through Arc's stdio bridge, on this installation and on a paired computer alike, which answers its
 * `initialize` and first `tools/list` at once from a catalogue the gateway prepared before the session opened (the
 * greeting its relay sends first).
 *
 * Why the bridge and not an HTTP server: Kimi Code 2.7.2 fixes the tool list it gives its model as a session opens, and
 * tools that arrive later reach Kimi and never its model (live check on a test instance, 21 Nov 2026: 107 tools discovered
 * over `/mcp`, 24 given to the model). With a stand-in model, a stdio server or an HTTP one that answers at once was
 * given to the model; an HTTP one that answers in 60 ms was not, from `session/new` or from Kimi's own `mcp.json`,
 * after a pause, or with its experimental tool select (`KIMI_CODE_EXPERIMENTAL_TOOL_SELECT`). Arc's route builds the
 * agent's tools per listing, slower than that, and a paired computer is further away still. The window is narrow: a stdio server that waits 25 ms before each answer
 * was left out too, and the bridge first listed at 62 ms and was left out until it stopped relaying
 * `notifications/initialized` (its first `fetch` held its event loop); since then it lists at about 30 ms and Kimi's
 * model was given the tools and called one, 4 runs of 4, with real Kimi Code against a stand-in model and an MCP server
 * that answers in 300 ms. Through the live gateway on a test instance (d297a77f0a, 21 Nov 2026) its model was given 131 tools,
 * its own 24 and Arc's 107, and called `mcp__player-one__context_search`, which the gateway answered. Kimi Code serves
 * no loopback port of its own (none open during that session).
 *
 * Verified on a test instance on 21 Nov 2026 (lane F, Kimi Code 2.7.2, which has Bash, Edit, Write and Agent under
 * `kimi acp`; 2.6.3 had no Bash). One `kimi-code` process serves every session, with its key and environment the
 * process's. It ignores the ACP fields for a system prompt and reads `AGENTS.md` from the session's working folder.
 * Its modes are `default` (asks before Bash), `plan` (refuses a write without asking), `auto` and `yolo`; it takes
 * extra folders. It accepts an MCP server over ACP at `session/new` without advertising it, unproven, so Arc does not
 * rely on it. It takes HTTP and SSE servers in `session/new` (advertised; only stdio ones were run end to end).
 */
export const KIMI_HARNESS = {
  id: "kimi",
  transportMode: "endpoint-routed",
  displayName: "Kimi Code",
  description:
    "Moonshot AI's coding agent for the terminal. Moonshot highlights multi-file refactoring and debugging, and it can run subagents for parallel work. Plan mode is its read-only setting.",
  logo: "/provider-logos/kimi.svg",
  avatarTint: "#E7E9F0",
  setupSkill: "kimi-setup",
  install: {
    npmPackage: "@moonshot-ai/kimi-code",
    binary: "kimi",
    binaryPaths: ["/usr/local/bin/kimi"],
    version: "2.7.2",
    // Before 2.0.1 Kimi Code has no `api_key_env` in its provider table and drops it without a word, so Arc's provider
    // has no key and `session/new` answers "Authentication required" before any request (0.36.1 and 2.0.0 refused,
    // 2.0.1, 2.1.0 and 2.7.2 reached a stand-in endpoint with the key; local check, 16 Dec 2026). 2.10.0 and later
    // need Node 24.15.
    minVersion: "2.0.1",
    node: "22.19.0",
  },
  acp: { command: "kimi acp", process: "per-session", verifiedWith: "Kimi Code 2.7.2" },
  home: ".kimi-code",
  login: { kind: "native-login" },
  provider: "kimi",
  fallbackProvider: "moonshot",
  routingProfile: "kimi-code",
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: false },
    // Its `prompt_cache_key` is the ACP session id (`session_<uuid>`): the same across a resume, `/compact` and its
    // Agent subagent (round 2 of the live check, 24 Nov 2026, Kimi Code 2.7.2, fold:div-example-runtime
    // `inbox/2026-11-24-harness-session-ids-round-2.md`). It sends no session header.
    sessionId: [{ from: "body", field: ["prompt_cache_key"] }],
  },
  models: { control: { kind: "bare" } },
  // Its `thinking` option (`thought_level`) offers off and on, or off and the model's efforts, only for a model with
  // thinking support (Kimi Code 2.7.2, `packages/acp-server/src/config-options.ts` `buildThinkingOption`); Arc's
  // config for its endpoint names no model's thinking yet.
  effort: { via: "acp-option", id: "thinking", levels: ["off", "on"], throughEndpoint: false },
  settings: { homeEnv: "KIMI_CODE_HOME" },
  systemPrompt: { via: "first-prompt" },
  instructionFile: "AGENTS.md",
  extraFolders: { via: "acp", field: "additionalDirectories" },
  reach: {
    readOnly: { via: "acp-mode", mode: "plan" },
    computer: { via: "acp-mode", mode: "yolo" },
  },
  runsOn: ["linux", "macos"],
  // No `serversInSession`: Kimi Code 2.7.2 starts each MCP server in a session of its own (lane L's live check on
  // a test instance, 22 Nov 2026: the bridge was its own session's leader), so Sidekick's relay cannot hold it to the
  // adapter's session.
  mcp: { arcMcp: "stdio-bridge", transports: ["http", "sse"], overAcp: false, quirks: [] },
  reporting: {
    maker: "Moonshot AI",
    // Kimi Code's anonymous telemetry (Kimi Code environment variables, read 25 Nov 2026).
    off: { env: { KIMI_DISABLE_TELEMETRY: "1" } },
    alsoStops: "Stops nothing else.",
    sources: ["https://moonshotai.github.io/kimi-code/en/configuration/env-vars.html"],
  },
  unverified: ["reach.computer", "skills"],
} as const satisfies HarnessDefinition;

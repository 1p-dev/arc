import type { HarnessDefinition } from "./types.js";

/**
 * GitHub Copilot CLI (`@github/copilot`, a Node loader for a native binary per platform). `copilot --acp` speaks ACP
 * over stdio; GitHub calls its ACP server a public preview (docs.github.com, "ACP server"; launched 28 Jan 2026).
 *
 * One account, Arc's (Frank, 22 Nov 2026: every harness talks only to Arc's endpoint, so no key enters its process):
 * Copilot's bring-your-own-key mode, from its environment alone (`COPILOT_PROVIDER_*`, which need no GitHub sign-in):
 * chat completions to Arc's OpenAI surface with the session's endpoint key, and the session's model, listed by its bare
 * id (`COPILOT_PROVIDER_MODEL_ID`) and sent by the qualified id that surface takes (`COPILOT_PROVIDER_WIRE_MODEL`). The
 * variables give it one model per process, so its session lists that model and `auto` only, and a chat's switch to
 * another is refused by it: Arc sets the session's own model back, and the switch takes at its next session
 * (`agents/harnesses/copilot.ts`; live on a test instance, 22 Nov 2026). A person's GitHub Copilot plan serves it the
 * same way: a GitHub Copilot account (Accounts) joins its list by itself, and Arc's endpoint sends its requests to
 * Copilot's API with that account's token (`extensions/github-copilot`). Its own GitHub sign-in is never used.
 * Its home (`COPILOT_HOME`) is a folder in the state dir, so its settings and sessions survive a redeploy.
 *
 * Live through Arc on a test instance on 22 Nov 2026 (471128913e): a harness agent on Arc's account (a Kimi Code account in its
 * list) answered, called Arc's `context_search` through the bridge on its command line, and in plan mode wrote no
 * file.
 *
 * Seen on a test instance on 22 Nov 2026 (lane M, Copilot CLI 1.0.114, against a stand-in model through its BYOK variables).
 * One process per session: its key and its sign-in are the process's. It advertises `loadSession`, `close` and `list`,
 * HTTP and SSE MCP servers, no extra folders and no system prompt; a system prompt in `session/new` (the spec field or
 * `_meta`) does not reach its model, and it reads `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and
 * `.github/copilot-instructions.md` from its working folder. Its modes are full ACP mode URLs: `#agent` (the default),
 * `#plan` and `#autopilot`. `#plan` refused a file write without asking ("Plan mode does not permit changes outside
 * the session folder"), though GitHub calls it a safety net, not a guarantee: a shell command whose effect it cannot
 * judge, or an MCP tool, can still change things. Its config options are `mode`, `model` (the session's models only:
 * any other is refused "not one of this session's models"), `allow_all` (permissions) and, for a model that has one,
 * `reasoning_effort`. It refuses stdio MCP servers from the client ("Rejecting non-http/sse MCP server … from client"),
 * and takes them at launch in `--additional-mcp-config`, which augments its MCP config for that process; a local
 * server it starts inherits its environment (seen), less the variables `--secret-env-vars` names.
 * `--secret-env-vars` keeps the named variables out of its shell and its MCP servers' environment: its endpoint key and
 * any GitHub token the environment might carry are named there (seen: neither reached a shell command).
 */
export const COPILOT_HARNESS = {
  id: "copilot",
  transportMode: "endpoint-routed",
  displayName: "GitHub Copilot CLI",
  description:
    "GitHub's coding agent for the terminal. It runs its own subagents and reads AGENTS.md; its plan mode blocks file edits but is no guarantee.",
  logo: "/harness-logos/copilot.svg",
  avatarTint: "#E8E6F2",
  setupSkill: "copilot-setup",
  // No install scripts: its platform binary comes from optional dependencies, so it installs under --ignore-scripts.
  install: {
    npmPackage: "@github/copilot",
    binary: "copilot",
    binaryPaths: ["/usr/local/bin/copilot"],
    version: "1.0.114",
  },
  acp: {
    command:
      "copilot --acp --no-auto-update --secret-env-vars=COPILOT_GITHUB_TOKEN,COPILOT_PROVIDER_API_KEY,COPILOT_PROVIDER_BEARER_TOKEN",
    process: "per-session",
    verifiedWith: "GitHub Copilot CLI 1.0.114, live on a test instance 22 Nov 2026",
  },
  home: ".copilot",
  login: { kind: "none" },
  provider: "github-copilot",
  routingProfile: "copilot-cli",
  // No `sessionId`: held to its account by its key alone. Nothing on its wire names the conversation, and its
  // `x-request-id` is new on each request (round 2 of the live check, 24 Nov 2026, GitHub Copilot CLI 1.0.114).
  endpoint: { surface: "openai", wire: "chat-completions", models: { kind: "served-id" } },
  // One model per session: its endpoint settings give its process one (`COPILOT_PROVIDER_MODEL_ID`), and its session
  // refuses any other ("not one of this session's models") (lane M, 22 Nov).
  models: { control: { kind: "bare" }, switchMidSession: false },
  // Its `reasoning_effort` option, for a model that has one (`copilot --help`: none to max, the levels depending on the
  // model). No bring-your-own-key session listed it on a test instance, so it is unseen.
  effort: {
    via: "acp-option",
    id: "reasoning_effort",
    levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    throughEndpoint: false,
  },
  settings: { homeEnv: "COPILOT_HOME" },
  systemPrompt: { via: "first-prompt" },
  instructionFile: "AGENTS.md",
  reach: {
    readOnly: { via: "acp-mode", mode: "https://agentclientprotocol.com/protocol/session-modes#plan" },
  },
  runsOn: ["linux", "macos"],
  mcp: {
    arcMcp: "stdio-bridge",
    transports: ["http", "sse"],
    overAcp: false,
    launchFlag: "--additional-mcp-config",
    quirks: ["refuses-session-stdio-servers"],
  },
  skills: { user: "~/.copilot/skills", project: ".github/skills" },
  reporting: {
    maker: "GitHub",
    // "Disable telemetry sent by the CLI. Does not affect server-side telemetry." (copilot-cli command reference, read
    // 25 Nov 2026). Not `COPILOT_OFFLINE`, which would also limit what the CLI may reach (the Arc lead, 25 Nov).
    off: { args: ["--disable-client-telemetry"] },
    alsoStops: "Stops nothing else; what GitHub records on its own servers is not affected.",
    sources: ["https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference"],
  },
  unverified: ["skills", "effort"],
} as const satisfies HarnessDefinition;

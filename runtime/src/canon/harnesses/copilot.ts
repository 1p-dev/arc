import type { HarnessDefinition } from "./types.js";

/**
 * GitHub Copilot CLI (`@github/copilot`, a Node loader for a native binary per platform). `copilot --acp` speaks ACP
 * over stdio; GitHub calls its ACP server a public preview (docs.github.com, "ACP server"; launched 28 Jan 2026).
 *
 * Two accounts, like every harness Arc runs:
 * - **Arc's own provider**: Copilot's bring-your-own-key mode, from its environment alone (`COPILOT_PROVIDER_*`, which
 *   need no GitHub sign-in): chat completions to Arc's OpenAI surface with the session's endpoint key, and the session's
 *   model, listed by its bare id (`COPILOT_PROVIDER_MODEL_ID`) and sent by the qualified id that surface takes
 *   (`COPILOT_PROVIDER_WIRE_MODEL`). The variables give it one model per process, so its session lists that model and
 *   `auto` only, and a chat's switch to another is refused by it: Arc sets the session's own model back, and the
 *   switch takes at its next session (`agents/harnesses/copilot.ts`; live on host.example.com, 22 Nov 2026).
 * - **Its own sign-in**: a GitHub token in `COPILOT_GITHUB_TOKEN`, which it reads before `GH_TOKEN`, `GITHUB_TOKEN` and a
 *   saved `copilot login`, filled from the Vault item the operator approved for it on its card (`acp.logins.copilot`): a fine-grained
 *   personal access token with the "Copilot Requests" permission, from a personal account (a classic `ghp_` token is
 *   ignored). Its models are then GitHub's for that account. Copilot Free has a monthly allowance of requests (seen on
 *   host.example.com, 22 Nov 2026: a one-word reply cost 0.15 of its credits).
 * Its home (`COPILOT_HOME`) is a folder in the state dir, so its settings and sessions survive a redeploy.
 *
 * On its own sign-in (host.example.com, 22 Nov 2026, a Copilot Free account, the token in `COPILOT_GITHUB_TOKEN`): `session/new`
 * and its later updates offered no model option and no `models` field, so on Copilot Free its chats run on whatever
 * GitHub picks and offer no model switch; a paid plan's list is unseen. It wrote no token into its home.
 *
 * Live through Arc on host.example.com on 22 Nov 2026 (471128913e): a harness agent on Arc's account (a Kimi Code account in its
 * list) answered, called Arc's `context_search` through the bridge on its command line, and in plan mode wrote no
 * file; one on its own sign-in, the Vault item named for it, answered.
 *
 * Seen on host.example.com on 22 Nov 2026 (lane M, Copilot CLI 1.0.114, against a stand-in model through its BYOK variables).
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
 * `--secret-env-vars` keeps the named variables out of its shell and its MCP servers' environment: its sign-in and its
 * endpoint key are named there (seen: neither reached a shell command).
 */
export const COPILOT_HARNESS = {
  id: "copilot",
  displayName: "GitHub Copilot CLI",
  description:
    "GitHub's coding agent for the terminal. It runs its own subagents and reads AGENTS.md; its plan mode blocks file edits but is no guarantee. On its own sign-in, Copilot Free has a monthly allowance of requests.",
  logo: "/harness-logos/copilot.svg",
  avatarTint: "#E8E6F2",
  setupSkill: "copilot-setup",
  install: { npmPackage: "@github/copilot", binary: "copilot", binaryPaths: ["/usr/local/bin/copilot"] },
  acp: {
    command:
      "copilot --acp --no-auto-update --secret-env-vars=COPILOT_GITHUB_TOKEN,COPILOT_PROVIDER_API_KEY,COPILOT_PROVIDER_BEARER_TOKEN",
    process: "per-session",
    verifiedWith: "GitHub Copilot CLI 1.0.114, live on host.example.com 22 Nov 2026",
  },
  home: ".copilot",
  login: { kind: "vault-token", tokenEnv: "COPILOT_GITHUB_TOKEN" },
  provider: "github-copilot",
  endpoint: { surface: "openai", wire: "chat-completions", models: { kind: "served-id" } },
  // One model per session: its endpoint settings give its process one (`COPILOT_PROVIDER_MODEL_ID`), and its session
  // refuses any other ("not one of this session's models"); on its own sign-in no session offered a model option
  // (lane M, 22 Nov).
  models: { control: { kind: "bare" }, switchMidSession: false },
  // Its `reasoning_effort` option, for a model that has one (`copilot --help`: none to max, the levels depending on the
  // model). Neither a bring-your-own-key session nor a Copilot Free one listed it on host.example.com, so it is unseen.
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
  mcp: {
    arcMcp: "stdio-bridge",
    transports: ["http", "sse"],
    overAcp: false,
    launchFlag: "--additional-mcp-config",
    quirks: ["refuses-session-stdio-servers"],
  },
  skills: { user: "~/.copilot/skills", project: ".github/skills" },
  unverified: ["skills", "effort"],
} as const satisfies HarnessDefinition;

import type { HarnessDefinition } from "./types.js";

/**
 * Kimi Code. Its own login is Kimi Code's membership (provider `kimi`), kept in its own home (`~/.kimi-code`). Behind
 * Arc's endpoint it speaks chat completions to the OpenAI surface from a Kimi home of Arc's (`KIMI_CODE_HOME`), which
 * lists only the models the endpoint serves from the session model's provider, by their qualified ids. Arc's MCP
 * reaches a session on this installation as an HTTP server in its `session/new`, at the gateway's loopback `/mcp` with
 * the session's credential in its header, held by the session's own process; on a paired computer it has none.
 *
 * Verified on host.example.com on 21 Nov 2026 (lane F, Kimi Code 2.7.2, which has Bash, Edit, Write and Agent under
 * `kimi acp`; 2.6.3 had no Bash). One `kimi-code` process serves every session, with its key and environment the
 * process's. It ignores the ACP fields for a system prompt and reads `AGENTS.md` from the session's working folder.
 * Its modes are `default` (asks before Bash), `plan` (refuses a write without asking), `auto` and `yolo`; it takes
 * extra folders. It accepts an MCP server over ACP at `session/new` without advertising it, unproven, so Arc does not
 * rely on it. It takes HTTP and SSE servers in `session/new` (advertised; only stdio ones were run end to end).
 */
export const KIMI_HARNESS = {
  id: "kimi",
  displayName: "Kimi Code",
  logo: "/provider-logos/kimi.svg",
  setupSkill: "kimi-setup",
  install: { npmPackage: "@moonshot-ai/kimi-code", binary: "kimi", binaryPaths: ["/usr/local/bin/kimi"] },
  acp: { command: "kimi acp", process: "per-session", verifiedWith: "Kimi Code 2.7.2" },
  home: ".kimi-code",
  login: { kind: "native-login" },
  provider: "kimi",
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: false },
  },
  models: { control: { kind: "bare" } },
  settings: { homeEnv: "KIMI_CODE_HOME" },
  systemPrompt: { via: "first-prompt" },
  instructionFile: "AGENTS.md",
  extraFolders: { via: "acp", field: "additionalDirectories" },
  reach: {
    readOnly: { via: "acp-mode", mode: "plan" },
    computer: { via: "acp-mode", mode: "yolo" },
  },
  mcp: { arcMcp: "http", transports: ["http", "sse"], overAcp: false, quirks: [] },
  unverified: ["reach.computer", "mcp", "skills"],
} as const satisfies HarnessDefinition;

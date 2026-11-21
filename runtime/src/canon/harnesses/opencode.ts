import type { HarnessDefinition } from "./types.js";

/**
 * OpenCode. It has no provider of its own: it runs on whatever accounts it is given. Behind Arc's endpoint it speaks
 * chat completions to the OpenAI surface from a config of Arc's carried inline in `OPENCODE_CONFIG_CONTENT`, the
 * source it reads last, naming one provider (`arc`) and the models the endpoint serves by `arc/<provider>/<model>`.
 * Arc's MCP is not connected to it yet.
 *
 * Verified on host.example.com on 21 Nov 2026 (lane F, OpenCode 1.19.6). One `opencode acp` process serves every session, with
 * its key, environment and settings the process's. It ignores the ACP fields for a system prompt; it reads
 * `AGENTS.md` from the session's working folder, and an agent in its settings whose prompt replaces its base prompt
 * can be chosen as a session's mode. Its modes are its agents: `build` asks for nothing, `plan` refuses a write
 * without asking. It takes no extra folders and no MCP server over ACP. Through Arc's endpoint on Claude Haiku its
 * calls failed with a 502 (it sends `max_tokens: 32000` and `tool_choice: "auto"`), the likely cause unconfirmed.
 */
export const OPENCODE_HARNESS = {
  id: "opencode",
  displayName: "OpenCode",
  setupSkill: "opencode-setup",
  install: { npmPackage: "opencode-ai", binary: "opencode", binaryPaths: ["/usr/local/bin/opencode"] },
  acp: { command: "npx -y opencode-ai acp", processModel: "process-per-session", verifiedWith: "OpenCode 1.19.6" },
  home: ".config/opencode",
  login: { kind: "native-login" },
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: true },
  },
  models: { control: { kind: "bare" } },
  settings: { contentEnv: "OPENCODE_CONFIG_CONTENT" },
  systemPrompt: {
    ways: [
      { via: "cwd-file", file: "AGENTS.md" },
      { via: "settings-agent", path: "agent.<name>.prompt" },
    ],
    scope: "session",
    fixedAtFirstStart: false,
  },
  reach: {
    readOnly: { via: "acp-mode", mode: "plan" },
    computer: { via: "acp-mode", mode: "build" },
  },
  mcp: { arcMcp: false, transports: ["http", "sse"], overAcp: false, quirks: [] },
  unverified: ["skills"],
} as const satisfies HarnessDefinition;

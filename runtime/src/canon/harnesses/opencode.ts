import type { HarnessDefinition } from "./types.js";

/**
 * OpenCode. It has no provider of its own: it runs on whatever accounts it is given. Behind Arc's endpoint it speaks
 * chat completions to the OpenAI surface from a config of Arc's carried inline in `OPENCODE_CONFIG_CONTENT`, the
 * source it reads last, naming one provider (`arc`) and the models the endpoint serves by `arc/<provider>/<model>`.
 * Arc's MCP is not connected to it yet, and how it takes a hand-over, extra folders and reach through its adapter is
 * for the verification lane to find (decision 23).
 */
export const OPENCODE_HARNESS = {
  id: "opencode",
  displayName: "OpenCode",
  setupSkill: "opencode-setup",
  install: { npmPackage: "opencode-ai", binary: "opencode", binaryPaths: ["/usr/local/bin/opencode"] },
  acp: { command: "npx -y opencode-ai acp" },
  login: { kind: "native-login", home: "~/.config/opencode" },
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: true },
  },
  models: { control: "bare" },
  settings: { contentEnv: "OPENCODE_CONFIG_CONTENT", defaultHome: "~/.config/opencode" },
  systemPrompt: { via: "first-prompt" },
  reach: {},
  mcp: { arcMcp: false, quirks: [] },
  unverified: ["systemPrompt", "extraFolders", "reach", "mcp", "skills"],
} as const satisfies HarnessDefinition;

import type { HarnessDefinition } from "./types.js";

/**
 * Kimi Code. Its own login is Kimi Code's membership (provider `kimi`), kept in its own home (`~/.kimi-code`). Behind
 * Arc's endpoint it speaks chat completions to the OpenAI surface from a Kimi home of Arc's (`KIMI_CODE_HOME`), which
 * lists only the models the endpoint serves from the session model's provider, by their qualified ids. Arc's MCP is
 * not connected to it yet, and how it takes a hand-over, extra folders and reach through its adapter is for the
 * verification lane to find (decision 23).
 */
export const KIMI_HARNESS = {
  id: "kimi",
  displayName: "Kimi Code",
  logo: "/provider-logos/kimi.svg",
  setupSkill: "kimi-setup",
  install: { npmPackage: "@moonshot-ai/kimi-code", binary: "kimi", binaryPaths: ["/usr/local/bin/kimi"] },
  acp: { command: "kimi acp" },
  login: { kind: "native-login", home: "~/.kimi-code" },
  provider: "kimi",
  endpoint: {
    surface: "openai",
    wire: "chat-completions",
    settingsProvider: "arc",
    models: { kind: "qualified", prefixed: false },
  },
  models: { control: "bare" },
  settings: { homeEnv: "KIMI_CODE_HOME", defaultHome: "~/.kimi-code" },
  systemPrompt: { via: "first-prompt" },
  reach: {},
  mcp: { arcMcp: false, quirks: [] },
  unverified: ["systemPrompt", "extraFolders", "reach", "mcp", "skills"],
} as const satisfies HarnessDefinition;

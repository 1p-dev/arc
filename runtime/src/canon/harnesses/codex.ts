import type { HarnessDefinition } from "./types.js";

/**
 * The codex-acp version Arc runs for Codex, on every install.
 *
 * codex-acp embeds Codex, and the models it offers are that Codex's. 1.13.1 is the first release on Codex 0.156.1 (its
 * changelog: "update codex to 0.156.1", agentclientprotocol/codex-acp#541), and Codex rust-v0.156.1 is the first that
 * offers the GPT-6 line ("Add GPT-6 Sol and Luna to the model catalog", openai/codex#47405). acpx's own range (^1.1.5)
 * let npm exec keep whichever version its cache held first, which on mai offered only older models (old tracker #852).
 * Raise it here, with the release that justifies it.
 */
export const CODEX_ACP_VERSION = "1.13.1";

/**
 * The id codex-acp gives its effort option. ACP names effort by its config option category, `thought_level`, and
 * codex-acp advertises its effort option as `reasoning_effort` in that category (src/ModelConfigOption.ts,
 * REASONING_EFFORT_CONFIG_ID), answering any id it does not know with JSON-RPC -32602 "Invalid params".
 */
export const CODEX_ACP_EFFORT_CONFIG_ID = "reasoning_effort";

const ADAPTER = { package: "@agentclientprotocol/codex-acp", version: CODEX_ACP_VERSION } as const;

/**
 * Codex. Behind Arc's endpoint it speaks the Responses API to the OpenAI surface; it reads a provider only from its
 * config file, so it gets a Codex home of Arc's (`CODEX_HOME`) naming the provider, and names models by the bare ids
 * the endpoint lists. Arc's model control sends bare ids with any old `[effort]` suffix taken off, and effort is a
 * config option of its own, `high` unless the session or its route names one.
 *
 * Its own inner sandbox (bubblewrap) cannot run inside a tenant's container, so on Linux a session defaults to the
 * adapter's no-inner-sandbox mode, `agent-full-access`. Read-only and `folder` reach are its `sandbox_mode` values
 * `read-only` and `workspace-write`; `workspace-write` has network off unless its config turns it on (decision 20).
 * The hand-over is its `developer_instructions` (followed in the instruction test of 21 Nov 2026, where a pointer to
 * the agent's files was ignored). Under an approval policy of never it runs an MCP tool only when approved by name.
 */
export const CODEX_HARNESS = {
  id: "codex",
  displayName: "Codex",
  logo: "/chatgpt-logo.png",
  setupSkill: "codex-setup",
  install: { npmPackage: "@openai/codex", binary: "codex", binaryPaths: ["/usr/local/bin/codex"] },
  acp: {
    command: `npx -y ${ADAPTER.package}@${ADAPTER.version}`,
    adapter: ADAPTER,
    effortOptionId: CODEX_ACP_EFFORT_CONFIG_ID,
    defaultEffort: "high",
    linuxDefaultMode: "agent-full-access",
  },
  login: { kind: "canonical-oauth", home: "~/.codex", stateFolder: "codex" },
  provider: "openai-codex",
  endpoint: { surface: "openai", wire: "responses", settingsProvider: "p1", models: { kind: "served-id" } },
  models: { control: "bare-without-effort" },
  settings: { homeEnv: "CODEX_HOME", defaultHome: "~/.codex" },
  systemPrompt: { via: "config", key: "developer_instructions" },
  extraFolders: { via: "config", key: "sandbox_workspace_write.writable_roots" },
  reach: {
    readOnly: { via: "config", key: "sandbox_mode", value: "read-only" },
    folder: { via: "config", key: "sandbox_mode", value: "workspace-write" },
    computer: { via: "acp-mode", mode: "agent-full-access" },
    network: { via: "config", key: "sandbox_workspace_write.network_access", value: true },
  },
  mcp: { arcMcp: true, quirks: ["approves-tools-by-name"] },
  skills: { user: "~/.agents/skills", project: ".agents/skills" },
  unverified: ["systemPrompt", "extraFolders", "reach.readOnly", "reach.folder", "reach.network"],
} as const satisfies HarnessDefinition;

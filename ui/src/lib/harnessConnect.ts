/**
 * How a coding harness connects to this instance's `/mcp` endpoint with a
 * harness key (planning/easy-mcp/README.md, "Keys and contacts"), and the
 * prompt that has it set itself up. One module for both places that show
 * them: the MCP page, with `<key>` where the key goes, and the dialog that
 * shows a new key once, with the key already in.
 *
 * Each line follows that harness's own documentation as of 2026-09-23:
 * - Claude Code: `claude mcp add --transport http <name> <url> --header ...`
 *   (code.claude.com/docs/en/mcp).
 * - Codex: `codex mcp add <name> --url <url> --bearer-token-env-var <VAR>`;
 *   Codex sends the variable's value as the bearer token and has no flag for
 *   a literal one (learn.chatgpt.com/docs/extend/mcp).
 * - Cursor: an `mcpServers` entry with `url` and `headers` in
 *   `~/.cursor/mcp.json` (cursor.com/docs/context/mcp).
 * - VS Code: a `servers` entry with `type: "http"`, `url` and `headers` in
 *   `mcp.json` (code.visualstudio.com/docs/agents/reference/mcp-configuration).
 * - Any other client: the common `mcpServers` shape with `type: "http"`.
 * - A client that only runs local (stdio) servers: `mcp-remote`, which
 *   bridges stdio to the HTTP endpoint (planning/easy-mcp/README.md,
 *   decision 10). Easy ships no stdio package of its own.
 *
 * No `@/` imports: the runtime's parity test loads this file by path.
 */

import { MCP_SETUP_TOOL } from "./mcpTools";

export type HarnessConnectLine = {
  harness: string;
  /** Where the line goes, when it is not a command to run. */
  where: string;
  line: string;
};

/** The MCP page, the one place these instructions live. */
export const MCP_PAGE_PATH = "/admin/mcp";

/** Where harness keys are made and revoked: the MCP tab of API keys. */
export const HARNESS_KEYS_PATH = "/admin/api-keys/mcp";

/** The name each harness files the server under. */
export const HARNESS_SERVER_NAME = "easy";

/** The environment variable Codex reads the key from. */
export const CODEX_TOKEN_ENV = "EASY_TOKEN";

/** What stands for the key wherever the key itself is not shown. */
export const HARNESS_KEY_PLACEHOLDER = "<key>";

/** The one address every harness connects to. */
export function mcpEndpointUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/mcp`;
}

export function harnessConnectLines(origin: string, token: string): HarnessConnectLine[] {
  const url = mcpEndpointUrl(origin);
  const authorization = `Bearer ${token}`;
  return [
    {
      harness: "Claude Code",
      where: "Run in a terminal.",
      line: `claude mcp add --transport http ${HARNESS_SERVER_NAME} ${url} --header "Authorization: ${authorization}"`,
    },
    {
      harness: "Codex",
      where: `Run in a terminal, and keep ${CODEX_TOKEN_ENV} set where you start Codex.`,
      line: `export ${CODEX_TOKEN_ENV}="${token}" && codex mcp add ${HARNESS_SERVER_NAME} --url ${url} --bearer-token-env-var ${CODEX_TOKEN_ENV}`,
    },
    {
      harness: "Cursor",
      where: "In ~/.cursor/mcp.json.",
      line: JSON.stringify({ mcpServers: { [HARNESS_SERVER_NAME]: { url, headers: { Authorization: authorization } } } }),
    },
    {
      harness: "VS Code",
      where: "In .vscode/mcp.json, or your user mcp.json.",
      line: JSON.stringify({
        servers: { [HARNESS_SERVER_NAME]: { type: "http", url, headers: { Authorization: authorization } } },
      }),
    },
    {
      harness: "Any MCP client",
      where: "In the client's MCP settings, for one that connects over HTTP.",
      line: JSON.stringify({
        mcpServers: { [HARNESS_SERVER_NAME]: { type: "http", url, headers: { Authorization: authorization } } },
      }),
    },
    {
      harness: "Local-only clients",
      where: "For a client that only runs local (stdio) servers, such as Claude Desktop: have it run this command.",
      line: `npx mcp-remote ${url} --header "Authorization: ${authorization}"`,
    },
  ];
}

/**
 * The prompt the operator pastes into a harness once the server is added. It
 * holds no key (the key is already in the harness's MCP settings), names the
 * key only when the page knows which key is meant, and has the harness do the
 * rest itself: call `setup`, save the skill where it says, and say what it
 * can do. The same words cover an update, so the harness keeps itself
 * current (operator, 2026-09-23).
 */
export function harnessSetupPrompt(origin: string, keyLabel?: string): string {
  const label = keyLabel?.trim();
  return [
    `You are connected to my Easy instance at ${mcpEndpointUrl(origin)}, as the MCP server "${HARNESS_SERVER_NAME}"${label ? `, with the key "${label}"` : ""}.`,
    `1. Call the ${MCP_SETUP_TOOL} tool on that server. Save the Easy skill it returns, unchanged, where it says for your harness.`,
    "2. Tell me in a line or two what you can do in Easy.",
    `Later, when Easy's server instructions name a newer skill version than the one you saved, call ${MCP_SETUP_TOOL} again and replace your copy. When I ask you to connect to Easy and watch, keep an eye on your inbox there and answer in the same chat.`,
  ].join("\n");
}

/**
 * Where each harness keeps the Easy skill, for saving it by hand. A copy of
 * `HARNESS_SKILL_LOCATIONS` in runtime/src/mcp-server/harness-skill.ts, which
 * the `setup` tool gives a harness; the parity test pins the two.
 */
export const HARNESS_SKILL_LOCATIONS: ReadonlyArray<{ harness: string; user: string; project: string }> = [
  { harness: "Claude Code", user: "~/.claude/skills/easy/SKILL.md", project: ".claude/skills/easy/SKILL.md" },
  { harness: "Codex", user: "~/.agents/skills/easy/SKILL.md", project: ".agents/skills/easy/SKILL.md" },
  { harness: "Cursor", user: "~/.cursor/skills/easy/SKILL.md", project: ".cursor/skills/easy/SKILL.md" },
  { harness: "VS Code", user: "~/.copilot/skills/easy/SKILL.md", project: ".github/skills/easy/SKILL.md" },
  {
    harness: "Any other harness that reads Agent Skills",
    user: "~/.agents/skills/easy/SKILL.md",
    project: ".agents/skills/easy/SKILL.md",
  },
];

/** For a harness with no skills at all. */
export const HARNESS_SKILL_FALLBACK =
  "A harness without skills keeps the text in its standing instructions instead, such as AGENTS.md or its rules.";

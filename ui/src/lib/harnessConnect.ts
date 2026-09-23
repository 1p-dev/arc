/**
 * One line of config per coding harness, to connect it to this instance's
 * `/mcp` endpoint with a harness key (planning/easy-mcp/README.md, "Keys and
 * contacts"). Shown once, beside the key, in the dialog that reveals it.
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
 */

export type HarnessConnectLine = {
  harness: string;
  /** Where the line goes, when it is not a command to run. */
  where: string;
  line: string;
};

/** The name each harness files the server under. */
export const HARNESS_SERVER_NAME = "easy";

/** The environment variable Codex reads the key from. */
export const CODEX_TOKEN_ENV = "EASY_TOKEN";

export function harnessConnectLines(origin: string, token: string): HarnessConnectLine[] {
  const url = `${origin.replace(/\/+$/, "")}/mcp`;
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
  ];
}

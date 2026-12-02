import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";

/**
 * The names of the three session tools a harness session finds, loads and calls the rest of its agent's Arc tools
 * with (`session-tool-loading.ts`). Their own module, importing nothing heavy, because the request reader
 * (`json-rpc-body.ts`) needs `tools_call`'s name to see the tool a call-through reaches, and the door's budgets read it.
 *
 * `tools_search` and `tools_load` are the names Arc's own agents find and load tools by: a harness reads the same
 * words in the skills. The agent tools of those names are never served to a harness (`tools_load` only works inside
 * an agent's own run), so these hold the names on its session MCP.
 */
export const SESSION_TOOLS_SEARCH_NAME = "tools_search";
export const SESSION_TOOLS_LOAD_NAME = TOOLS_LOAD_NAME;
export const SESSION_TOOLS_CALL_NAME = "tools_call";

/**
 * Prefixes a coding harness's MCP client attaches to this server's tool names (`mcp__player-one__` in Claude Code and
 * Codex, `mcp_player-one_` in Antigravity). Stripped at most once by `tools_search`, `tools_call`, and `calledToolNames`
 * so a harness naming its own prefixed tool resolves to the exact bare name and still counts against that tool's budget.
 */
const HARNESS_MCP_TOOL_PREFIXES = ["mcp__player-one__", "mcp_player-one_"] as const;

export function stripHarnessMcpToolPrefix(name: string): string {
  for (const prefix of HARNESS_MCP_TOOL_PREFIXES) {
    if (name.startsWith(prefix)) {
      return name.slice(prefix.length);
    }
  }
  return name;
}

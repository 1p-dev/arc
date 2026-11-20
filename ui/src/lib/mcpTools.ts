/**
 * What a coding harness can do over MCP, as the MCP page says it: each tool,
 * the scope that opens it, and a few plain words.
 *
 * A copy across the wire: the owner is the runtime's tool list
 * (runtime/src/mcp-server/tools/*.ts, gathered as `MCP_TOOLS`), and
 * runtime/src/mcp-server/harness.ui-parity.test.ts fails when a tool's name
 * or scope here drifts from it. Tools from lanes that have not landed yet are
 * listed with their final names and scopes (private-repo/1p/plans/easy-mcp/PLAN.md,
 * "Scopes"); the parity test names them until they arrive.
 *
 * No `@/` imports: the runtime's parity test loads this file by path.
 */

import type { McpScope } from "./apiKeyScopes";

/** The scope of a tool every key may call, whatever it was given. */
export const MCP_ANY_SCOPE = "any";

/** The tool a harness calls first, to set itself up. The setup prompt names it from here. */
export const MCP_SETUP_TOOL = "setup";

export type McpToolSummary = {
  name: string;
  scope: Exclude<McpScope, "mcp.owner"> | typeof MCP_ANY_SCOPE;
  /** What it does, in the operator's words. */
  what: string;
};

/** In the order the page lists them: setup, then scope by scope. */
export const MCP_TOOL_SUMMARIES: readonly McpToolSummary[] = [
  {
    name: MCP_SETUP_TOOL,
    scope: MCP_ANY_SCOPE,
    what: "Tells the harness who it is here and what its key allows, and gives it the Player One skill.",
  },
  { name: "agents_list", scope: "mcp.read", what: "Lists your agents." },
  { name: "chats_list", scope: "mcp.read", what: "Lists recent chats." },
  { name: "chat_read", scope: "mcp.read", what: "Reads a chat, or only what is new in it." },
  { name: "decisions_list", scope: "mcp.read", what: "Lists the decisions waiting for you." },
  { name: "inbox", scope: "mcp.read", what: "Reads the messages your agents left for the harness." },
  { name: "chat_start", scope: "mcp.chat", what: "Starts a chat with an agent." },
  { name: "chat_send", scope: "mcp.chat", what: "Adds a message to a chat." },
  { name: "decision_answer", scope: "mcp.decide", what: "Answers a decision, recorded as the harness's answer." },
  { name: "notify_operator", scope: "mcp.notify", what: "Sends you a notification." },
  { name: "memory_search", scope: "mcp.memory", what: "Searches what Player One knows." },
  { name: "memory_read", scope: "mcp.memory", what: "Reads what a search found." },
  { name: "memory_spaces", scope: "mcp.memory", what: "Lists the memory spaces, with each one's ref and what it holds." },
];

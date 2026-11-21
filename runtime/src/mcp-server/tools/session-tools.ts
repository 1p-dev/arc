import type { McpSessionToolDefinition } from "../tool-definition.js";
import { MANAGER_RESPOND_TOOL } from "./manager-respond.js";
import { SESSION_JOURNAL_TOOL, SESSION_LOCK_TOOL } from "./session-arc.js";
import { SESSION_CONTEXT_SEARCH_TOOL } from "./session-search.js";

/**
 * Every tool a harness session's credential opens, in the order
 * `tools/list` shows them: its report to whoever started it, Arc's journal and
 * locks, written and held as itself, and the starter's agent's context_search.
 * It messages any other agent or chat with its agent's own `teammate`, served
 * beside these (`session-agent-tools.ts`): one messaging tool, not two.
 */
export const MCP_SESSION_TOOLS: readonly McpSessionToolDefinition[] = [
  MANAGER_RESPOND_TOOL,
  SESSION_JOURNAL_TOOL,
  SESSION_LOCK_TOOL,
  SESSION_CONTEXT_SEARCH_TOOL,
];

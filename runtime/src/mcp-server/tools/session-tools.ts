import type { McpSessionToolDefinition } from "../tool-definition.js";
import { MANAGER_RESPOND_TOOL } from "./manager-respond.js";
import { SESSION_JOURNAL_TOOL, SESSION_LOCK_TOOL } from "./session-arc.js";
import { SESSION_TEAMMATE_SEND_TOOL } from "./session-teammate.js";

/**
 * Every tool a harness session's credential opens, in the order `tools/list`
 * shows them: its report to whoever started it, Arc's journal and locks,
 * written and held as itself, and its message to another session of its arc.
 */
export const MCP_SESSION_TOOLS: readonly McpSessionToolDefinition[] = [
  MANAGER_RESPOND_TOOL,
  SESSION_JOURNAL_TOOL,
  SESSION_LOCK_TOOL,
  SESSION_TEAMMATE_SEND_TOOL,
];

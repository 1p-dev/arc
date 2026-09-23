import type { McpToolDefinition } from "../tool-definition.js";
import { CHAT_TOOLS } from "./chat.js";
import { INBOX_TOOLS } from "./inbox.js";
import { MEMORY_TOOLS } from "./memory.js";
import { READ_TOOLS } from "./read.js";
import { createSetupTool } from "./setup.js";

/**
 * Every MCP tool, in the order `tools/list` shows them. Each lane owns one
 * file; this list only gathers them, so lanes never edit the same line.
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  ...READ_TOOLS,
  ...CHAT_TOOLS,
  ...MEMORY_TOOLS,
  ...INBOX_TOOLS,
  // setup names the caller's tools, so it reads this list when it is called.
  createSetupTool(() => MCP_TOOLS),
];

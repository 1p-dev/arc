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

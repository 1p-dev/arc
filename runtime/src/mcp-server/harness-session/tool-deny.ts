import { TOOLS_CODING } from "../../agents/tools/policy/agent-tool-groups.js";
import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";

/**
 * The agent tools a coding harness's session MCP never serves, whatever its
 * agent's policy allows (harness agents plan, contract 7). The list is fixed:
 * `gateway.tools.allow`, which can lift the HTTP door's own deny list, does
 * not reach it.
 *
 * - What the harness does itself: its own shell and file tools (the coding
 *   tools, which the door's standalone tool set lacks anyway), and its own
 *   web fetch, web search and browser.
 * - What would let it act outside its own work: `sessions_spawn` (a second
 *   door for starting sessions, beside `teammate`), `cron` (the scheduler),
 *   `gateway` and `site_admin` (this installation's configuration).
 * - What only an agent's own run can carry out: `tools_load` attaches tools to
 *   the run it is called in, and `sessions_yield` ends that run's turn; a
 *   harness has neither run.
 */
export const HARNESS_SESSION_MCP_TOOL_DENY: readonly string[] = [
  "web_fetch",
  "web_search",
  "browser",
  "sessions_spawn",
  "cron",
  "gateway",
  "site_admin",
  ...TOOLS_CODING,
  TOOLS_LOAD_NAME,
  "sessions_yield",
];

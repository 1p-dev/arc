import { HARNESS_WITHOUT_TOOLS } from "../../agents/agent-profiles/layers.js";
import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";

/**
 * The agent tools a coding harness's session MCP never serves, whatever its
 * agent's policy allows (harness agents plan, contract 7). The list is fixed:
 * `gateway.tools.allow`, which can lift the HTTP door's own deny list, does
 * not reach it.
 *
 * - What a harness agent is never given (`HARNESS_WITHOUT_TOOLS`, which its
 *   `harness` profile leaves out of its policy too): what the harness does
 *   itself (its shell, files, web and browser), the web interface's own tools,
 *   and the starts and settings that stay Arc's (`sessions_spawn`, `cron`,
 *   `gateway`, `site_admin`). Read from the profile's list, so an agent
 *   whose policy was widened by hand still never gets them here.
 * - What only an agent's own run can carry out: `tools_load` attaches tools to
 *   the run it is called in, and `sessions_yield` ends that run's turn; a
 *   harness has neither run.
 */
export const HARNESS_SESSION_MCP_TOOL_DENY: readonly string[] = [
  ...HARNESS_WITHOUT_TOOLS,
  TOOLS_LOAD_NAME,
  "sessions_yield",
];

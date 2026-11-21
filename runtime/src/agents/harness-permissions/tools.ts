import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";
import { HARNESS_WITHOUT_TOOLS } from "../agent-profiles/layers.js";
import { normalizeToolName } from "../tool-policy-shared.js";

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

/**
 * How the agent tool door is opened for a harness session's MCP
 * (`mcp-server/tools/session-agent-tools.ts`): never the fixed list above nor a
 * name the session already holds as a session tool (`reserved`), its agent's
 * allowlist as a ceiling (an empty one serves nothing), and never as the
 * owner, since a harness's session principal never owns the installation.
 */
export function harnessToolDoorLimits(reserved: Iterable<string>): {
  deny: string[];
  clampToAgentAllowlist: true;
  senderIsOwner: false;
} {
  return { deny: [...HARNESS_SESSION_MCP_TOOL_DENY, ...reserved], clampToAgentAllowlist: true, senderIsOwner: false };
}

/**
 * The agent tools a READ-ONLY harness agent is served (security review of arc/ha-int, M4): reads, searches and
 * the views of its own tree, and nothing that writes, starts or sends. Fail closed: a tool not named here is not
 * served to it, so a new tool reaches a read-only agent only once it is added. Its session tools (journal, lock,
 * teammate_send, manager_respond, context_search) are its own and stay; names are compared as the policy reads
 * them (`normalizeToolName`: `oc_` and the renamed spellings fold away).
 */
const HARNESS_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(
  [
    "workspace_list",
    "workspace_list_files",
    "workspace_read_file",
    "workspace_search",
    "context_search",
    "search_query",
    "skills_search",
    "summarise_file",
    "session_digest",
    "session_reports",
    "sessions_list",
    "sessions_history",
    "agents_list",
    "teammate_inbox",
    "resource_status",
    "memory_search",
    "memory_get",
    "memory_read",
    "vault",
  ].map(normalizeToolName),
);

/** Whether a harness agent's session is served this agent tool, by its read-only setting. */
export function harnessToolServed(name: string, agent: { readOnly: boolean }): boolean {
  return !agent.readOnly || HARNESS_READ_ONLY_TOOLS.has(normalizeToolName(name));
}

/**
 * Whether a session's agent gives it a policy at all, from its `agent_harness` row as read for it: only a
 * harness agent's own row does (review, M6). An
 * ordinary agent that happens to carry a harness's name (a seed skipped because the id was taken) lends none, so a
 * harness session keyed by it is served no agent tools.
 */
export function harnessSessionHasPolicy<Row>(harnessRow: Row | undefined): harnessRow is Row {
  return harnessRow !== undefined;
}

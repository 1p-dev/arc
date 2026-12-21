import { TOOLS_LOAD_NAME } from "../../canon/tools-load-call.js";
import { HARNESS_OWN_TOOLS, HARNESS_WITHOUT_TOOLS, WEB_INTERFACE_TOOLS } from "../agent-profiles/layers.js";
import { normalizeToolName } from "../tool-policy-shared.js";

/**
 * The agent tools a coding harness's session MCP never serves for a harness
 * agent, whatever its agent's policy allows (harness agents plan, contract 7).
 * The list is fixed: `gateway.tools.allow`, which can lift the HTTP door's own
 * deny list, does not reach it.
 */
export const HARNESS_SESSION_MCP_TOOL_DENY: readonly string[] = [
  ...HARNESS_WITHOUT_TOOLS,
  TOOLS_LOAD_NAME,
  "sessions_yield",
];

/**
 * The agent tools a coding harness's session MCP never serves for an ordinary
 * trusted agent's own harness chat: what the harness does itself (files, shell,
 * web, browser), the web-interface tools, and run-scoped tools (`tools_load`,
 * `sessions_yield`). Session-start and owner-gated tools (`sessions_spawn`,
 * `cron`, `gateway`, `site_admin`) remain governed by the ordinary agent's own
 * allowlist and turn owner authority, no wider than on Arc itself.
 */
export const ORDINARY_HARNESS_SESSION_MCP_TOOL_DENY: readonly string[] = [
  ...WEB_INTERFACE_TOOLS,
  ...HARNESS_OWN_TOOLS,
  TOOLS_LOAD_NAME,
  "sessions_yield",
];

/**
 * How the agent tool door is opened for a harness session's MCP
 * (`mcp-server/tools/session-agent-tools.ts`): never the fixed list above nor a
 * name the session already holds as a session tool (`reserved`), its agent's
 * allowlist as a ceiling (an empty one serves nothing), and never as the owner
 * for a harness agent. An ordinary trusted agent's own harness chat keeps its
 * session-start and owner rights (`senderIsOwner` derived from the session's
 * recorded `ownerAuthority` and inside turn origin), never wider than on Arc.
 */
export function harnessToolDoorLimits(
  reserved: Iterable<string>,
  options?: { ordinaryTrustedAgent?: boolean; senderIsOwner?: boolean },
): {
  deny: string[];
  clampToAgentAllowlist: true;
  senderIsOwner: boolean;
} {
  if (options?.ordinaryTrustedAgent === true) {
    return {
      deny: [...ORDINARY_HARNESS_SESSION_MCP_TOOL_DENY, ...reserved],
      clampToAgentAllowlist: true,
      senderIsOwner: options.senderIsOwner === true,
    };
  }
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

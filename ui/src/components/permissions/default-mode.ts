import { setSiteMode, type ApprovalsEdit, type ExecApprovalsFile } from "@/gateway/execPermissions";
import { agentPermissionSurface, type AgentPermissionSurface } from "@/lib/agent-detail-policy";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import { isPermissionMode, type PermissionMode } from "@/lib/permissionModes";

/**
 * "Default for all agents" in Chat settings › All chats › Security, under the Global settings line (Frank, 2026-11-15:
 * "instead of a switch on that modal, let's just put a dividing line --global settings--"; it replaced the Set for
 * all agents switch). No new runtime concept: one write of the approvals file through `exec.approvals.set`, the agent
 * page's own `setSiteMode`. It sets the site default and nothing else, so the agents that follow the default change
 * with it, an agent made later starts on it, and an agent with a level of its own keeps it. A program an agent has
 * blocked stays blocked: blocks are not part of the level.
 *
 * Agents the levels do not govern are left alone and named in the confirmation, by the same rule the agent page uses
 * (`agentPermissionSurface`): a sandboxed agent's commands run in its jail, a shared agent's permissions are set on
 * the instance it runs on, the passthrough agent has no tools, and an agent the roster has not described yet gets no
 * control until it is.
 */

export type RosterAgent = { id: string; name?: string; sandbox?: boolean; executionKind?: AgentExecutionKind };

export type SkippedSurface = Exclude<AgentPermissionSurface, "modes">;

/** Why an agent is left out, as the confirmation says it after its name. */
export const SKIPPED_REASON: Readonly<Record<SkippedSurface, string>> = {
  sandboxed: "sandboxed, its commands run in its jail",
  remote: "shared, its permissions are set where it runs",
  passthrough: "no tools, it only relays to its model",
  unclassified: "not known yet where it runs",
};

export type DefaultModePlan = {
  mode: PermissionMode;
  /** The agents that follow the default and so change with it, by name. */
  changing: string[];
  /** The agents that keep a level of their own, by name, with that level. */
  keeping: Array<{ name: string; mode: PermissionMode }>;
  skipped: Array<{ name: string; surface: SkippedSurface }>;
  /** An agent that changes has programs blocked, which stay blocked. */
  keepsBlocked: boolean;
  edit: ApprovalsEdit;
};

const nameOf = (agent: RosterAgent) => agent.name?.trim() || agent.id;

export function planDefaultMode(file: ExecApprovalsFile, agents: readonly RosterAgent[], mode: PermissionMode): DefaultModePlan {
  const siteMode = isPermissionMode(file.defaults?.mode) ? file.defaults.mode : null;
  const following: RosterAgent[] = [];
  const keeping: DefaultModePlan["keeping"] = [];
  const skipped: DefaultModePlan["skipped"] = [];
  for (const agent of agents) {
    const surface = agentPermissionSurface(agent);
    if (surface !== "modes") {
      skipped.push({ name: nameOf(agent), surface });
      continue;
    }
    const own = file.agents?.[agent.id]?.mode;
    if (isPermissionMode(own)) keeping.push({ name: nameOf(agent), mode: own });
    else following.push(agent);
  }
  // The agents that follow the default change with it, unless it is already the level they run under.
  const changing = siteMode === mode ? [] : following;
  return {
    mode,
    changing: changing.map(nameOf),
    keeping,
    skipped,
    keepsBlocked: changing.some((agent) => (file.agents?.[agent.id]?.allowlist ?? []).some((entry) => entry.blocked === true)),
    edit: setSiteMode(mode),
  };
}

/** "Mai", "Mai and Nova", "Mai, Nova and Rex", "Mai, Nova, Rex and 4 more". */
export function listNames(names: readonly string[], shown = 3): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length <= shown + 1) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

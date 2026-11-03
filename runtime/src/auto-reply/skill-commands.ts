import fs from "node:fs";
import { listAgentIds, resolveAgentSkillsFilter, resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { buildWorkspaceSkillCommandSpecs, type SkillCommandSpec } from "../agents/skills.js";
import type { PlayerOneConfig } from "../config/config.js";
import { logVerbose } from "../globals.js";
import { getRemoteSkillEligibility } from "../infra/skills-remote.js";
import { resolveSessionProjectSkillsContext } from "../projects/skill-context.js";
import { listReservedChatSlashCommandNames } from "./skill-commands-base.js";
export { listReservedChatSlashCommandNames, resolveSkillCommandInvocation } from "./skill-commands-base.js";

export function listSkillCommandsForWorkspace(params: {
  workspaceDir: string;
  cfg: PlayerOneConfig;
  skillFilter?: string[];
  sessionKey?: string;
  agentId?: string;
}): SkillCommandSpec[] {
  const project = resolveSessionProjectSkillsContext({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
  });
  return buildWorkspaceSkillCommandSpecs(params.workspaceDir, {
    config: params.cfg,
    skillFilter: params.skillFilter,
    projectSkillsDirs: project?.skillsDirs,
    eligibility: { remote: getRemoteSkillEligibility() },
    reservedNames: listReservedChatSlashCommandNames(),
  });
}

function dedupeBySkillName(commands: SkillCommandSpec[]): SkillCommandSpec[] {
  const seen = new Set<string>();
  const out: SkillCommandSpec[] = [];
  for (const cmd of commands) {
    const key = cmd.skillName.trim().toLowerCase();
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    out.push(cmd);
  }
  return out;
}

type SkillCommandWorkspace = { workspaceDir: string; skillFilter?: string[] };

/** One workspace per canonical directory, with the merged filter of every agent that uses it. */
function resolveSkillCommandWorkspaces(params: { cfg: PlayerOneConfig; agentIds?: string[] }): SkillCommandWorkspace[] {
  const mergeSkillFilters = (existing?: string[], incoming?: string[]): string[] | undefined => {
    // undefined = no allowlist (unrestricted); [] = explicit empty allowlist (no skills).
    // If any agent is unrestricted for this workspace, keep command discovery unrestricted.
    if (existing === undefined || incoming === undefined) {
      return undefined;
    }
    // An empty allowlist contributes no skills but does not widen the merge to unrestricted.
    if (existing.length === 0) {
      return Array.from(new Set(incoming));
    }
    if (incoming.length === 0) {
      return Array.from(new Set(existing));
    }
    return Array.from(new Set([...existing, ...incoming]));
  };

  const agentIds = params.agentIds ?? listAgentIds(params.cfg);
  // Group by canonical workspace to avoid duplicate registration when multiple
  // agents share the same directory (#5717), while still honoring per-agent filters.
  const workspaceFilters = new Map<string, SkillCommandWorkspace>();
  for (const agentId of agentIds) {
    const workspaceDir = resolveAgentWorkspaceDir(params.cfg, agentId);
    if (!fs.existsSync(workspaceDir)) {
      logVerbose(`Skipping agent "${agentId}": workspace does not exist: ${workspaceDir}`);
      continue;
    }
    let canonicalDir: string;
    try {
      canonicalDir = fs.realpathSync(workspaceDir);
    } catch {
      logVerbose(`Skipping agent "${agentId}": cannot resolve workspace: ${workspaceDir}`);
      continue;
    }
    const skillFilter = resolveAgentSkillsFilter(params.cfg, agentId);
    const existing = workspaceFilters.get(canonicalDir);
    if (existing) {
      existing.skillFilter = mergeSkillFilters(existing.skillFilter, skillFilter);
      continue;
    }
    workspaceFilters.set(canonicalDir, {
      workspaceDir,
      skillFilter,
    });
  }
  return [...workspaceFilters.values()];
}

/** One workspace's commands, claiming their names in `used` so a later workspace cannot reuse them. */
function collectWorkspaceSkillCommands(
  cfg: PlayerOneConfig,
  workspace: SkillCommandWorkspace,
  used: Set<string>,
  entries: SkillCommandSpec[],
): void {
  const commands = buildWorkspaceSkillCommandSpecs(workspace.workspaceDir, {
    config: cfg,
    skillFilter: workspace.skillFilter,
    eligibility: { remote: getRemoteSkillEligibility() },
    reservedNames: used,
  });
  for (const command of commands) {
    used.add(command.name.toLowerCase());
    entries.push(command);
  }
}

export function listSkillCommandsForAgents(params: { cfg: PlayerOneConfig; agentIds?: string[] }): SkillCommandSpec[] {
  const used = listReservedChatSlashCommandNames();
  const entries: SkillCommandSpec[] = [];
  for (const workspace of resolveSkillCommandWorkspaces(params)) {
    collectWorkspaceSkillCommands(params.cfg, workspace, used, entries);
  }
  return dedupeBySkillName(entries);
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * `listSkillCommandsForAgents`, handing the event loop back between
 * workspaces. The listing reads and parses every skill of every agent's
 * workspace synchronously: 2.3 s in one block on tenant-1a2b3c4e, whose 22 agents
 * made Discord list 197 commands (#882). In slices, a caller running after the
 * boot holds the loop for one workspace at a time instead. Same answer, same
 * order.
 */
export async function listSkillCommandsForAgentsInSlices(params: {
  cfg: PlayerOneConfig;
  agentIds?: string[];
  yieldBetween?: () => Promise<void>;
}): Promise<SkillCommandSpec[]> {
  const yieldBetween = params.yieldBetween ?? yieldToEventLoop;
  const used = listReservedChatSlashCommandNames();
  const entries: SkillCommandSpec[] = [];
  const workspaces = resolveSkillCommandWorkspaces(params);
  for (const [index, workspace] of workspaces.entries()) {
    if (index > 0) {
      await yieldBetween();
    }
    collectWorkspaceSkillCommands(params.cfg, workspace, used, entries);
  }
  return dedupeBySkillName(entries);
}

export const __testing = {
  dedupeBySkillName,
};

// A version 1 backup, the oldest format, names no projects, so it is imported
// without a plan (`planImport` answers null) and the apply writes every item it
// holds. The choices only a plan carries out are refused here, before anything
// is written: leaving items out, and an item here in place of a missing one.
// Ignored, they brought in what the operator had left out, over what was here.
// So are the agents such an import fails on once it is under way, because the
// way out of a partial import (select every item) would lead straight to them.

import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { hasFixedProjects } from "../projects/store.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { canonicalAgentTargets } from "./agent-target-id.js";
import { getApplier } from "./apply.js";
import type { EntityDiff, ImportResolution } from "./import-types.js";
import { parseDepId, type ManifestEntity } from "./manifest.js";

/** A choice a version 1 backup's import cannot carry out. */
export class WholeBackupImportRefusal extends Error {
  readonly code = "whole_backup_only";
  constructor(message: string) {
    super(message);
    this.name = "WholeBackupImportRefusal";
  }
}

export const PARTIAL_WHOLE_BACKUP_REFUSAL =
  "This backup is in Arc's oldest format, which can only be imported whole. Nothing was imported. To import all of it, select every item.";

export const MAPPED_WHOLE_BACKUP_REFUSAL =
  'This backup is in Arc\'s oldest format, which can\'t use an existing item in place of a missing one. Nothing was imported. Set each "Use an existing …" back to "Don\'t map it". Items that need something missing are then left out.';

/** The agent's confirm card is written from the plan, and there is none, so nobody could say yes to it knowingly. */
export const AGENT_WHOLE_BACKUP_REFUSAL =
  "This backup is in Arc's oldest format, which an agent can't import. Nothing was imported. The operator can import it at Admin > Backups > Restore (`/admin/backups/restore`), where they choose the project its items go into.";

/** An agent whose presence alone fails the import: Engram, which is never overwritten, or one with fixed projects that is not registered here. */
export function heldAgentRefusal(names: readonly string[]): string {
  return `This backup is in Arc's oldest format and holds ${names.join(", ")}, so this version of Arc can't import it. Nothing was imported. If you still have the Arc it came from, update that Arc and make a new backup there.`;
}

/** Main and the System agents: their projects are fixed, and the import links every agent it writes to the chosen project. */
export function fixedAgentRefusal(names: readonly string[]): string {
  const named = names.join(", ");
  return `This backup is in Arc's oldest format, and this version of Arc can't overwrite ${named} from it or add ${names.length > 1 ? "them" : "it"} to a project. Nothing was imported. Set ${named} to "Keep what's here", leave "add to project" unticked, and try again.`;
}

/** Engram's own workspace, here under the backup's id: kept it stops nothing, overwritten it fails the import. */
export const ENGRAM_WORKSPACE_REFUSAL =
  "This backup is in Arc's oldest format, and this version of Arc can't overwrite Engram's workspace from it. Nothing was imported. Set Engram's workspace to \"Keep what's here\" and try again.";

const namesOf = (items: readonly EntityDiff[]) => items.map((item) => item.name);

/** The keys of the backup's workspaces that are Engram's: a workspace needs the agent it belongs to. */
function engramWorkspaceKeys(entities: readonly ManifestEntity[]): Set<string> {
  const ofEngram = (dep: string) => {
    const parsed = parseDepId(dep);
    return parsed?.type === "agent" && normalizeAgentId(parsed.id) === ENGRAM_AGENT_ID;
  };
  return new Set(
    entities.flatMap((entity) =>
      entity.type === "workspace" && entity.deps.some(ofEngram) ? [`workspace:${entity.id}`] : [],
    ),
  );
}

/** Throws when the import would fail on an agent of the backup, or on Engram's workspace, and take everything back. */
function assertImportableAgents(
  resolution: ImportResolution,
  diff: readonly EntityDiff[],
  entities: readonly ManifestEntity[],
): void {
  // One that needs something missing is left out by the import itself, so it fails nothing.
  const applied = diff.filter((item) => item.action !== "missing_dep");
  const agents = applied.filter((item) => item.type === "agent");
  const engramKeys = engramWorkspaceKeys(entities);
  const engramWorkspaces = applied.filter((item) => engramKeys.has(`${item.type}:${item.id}`));
  // Asked by the backup's own id, as the import does: the preview may call one here that has another id.
  const isHere = (workspace: EntityDiff) => getApplier("workspace").exists(workspace.id);
  const agentTargets = canonicalAgentTargets(entities);
  const fixed = agents.filter((agent) => hasFixedProjects("agent", agentTargets[`agent:${agent.id}`] ?? agent.id));
  const held = agents.filter(
    (agent) =>
      normalizeAgentId(agent.id) === ENGRAM_AGENT_ID || (fixed.includes(agent) && agent.action !== "collision"),
  );
  if (held.length > 0) {
    throw new WholeBackupImportRefusal(heldAgentRefusal(namesOf(held)));
  }
  if (engramWorkspaces.some((workspace) => !isHere(workspace))) {
    throw new WholeBackupImportRefusal(heldAgentRefusal(["Engram's workspace"]));
  }
  const changed = fixed.filter((agent) => {
    const key = `agent:${agent.id}`;
    return resolution.perEntity[key] !== "skip" || resolution.linkExistingToProjects?.includes(key);
  });
  if (changed.length > 0) {
    throw new WholeBackupImportRefusal(fixedAgentRefusal(namesOf(changed)));
  }
  if (engramWorkspaces.some((workspace) => resolution.perEntity[`workspace:${workspace.id}`] !== "skip")) {
    throw new WholeBackupImportRefusal(ENGRAM_WORKSPACE_REFUSAL);
  }
}

/** Throws when the resolution holds a choice the import of a version 1 backup would ignore. */
export function assertWholeBackupChoices(
  resolution: ImportResolution,
  diff: readonly EntityDiff[],
  entities: readonly ManifestEntity[],
): void {
  assertImportableAgents(resolution, diff, entities);
  const selected = resolution.selectedEntityKeys ? new Set(resolution.selectedEntityKeys) : null;
  const leavesOut =
    (selected !== null && diff.some((item) => !selected.has(`${item.type}:${item.id}`))) ||
    (resolution.exceptEntityKeys?.length ?? 0) > 0 ||
    (resolution.exceptChatKinds?.length ?? 0) > 0;
  if (leavesOut) {
    throw new WholeBackupImportRefusal(PARTIAL_WHOLE_BACKUP_REFUSAL);
  }
  if (Object.values(resolution.entityIdMap ?? {}).some((target) => target.trim())) {
    throw new WholeBackupImportRefusal(MAPPED_WHOLE_BACKUP_REFUSAL);
  }
}

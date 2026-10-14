/**
 * A Memory Space whose folder lost its workspace registration (agency-agent#901).
 *
 * Sleep addresses a Space through the registered workspace that contains it.
 * When no registered workspace contains the Space, the Space itself can be
 * perfectly intact: its files, contracts and Fold index are all there, and
 * only the `workspaces` row for its folder is gone (a workspace deleted from
 * the list, a registration lost in a move). A live Space consolidating for two
 * and a half months was turned off for good over exactly that, and came back
 * the moment the operator registered the same folder by hand.
 *
 * So the platform does what the operator did, through the workspace
 * registry's own owner, when doing it is safe:
 *
 * - the Space's root is a directory holding its contracts;
 * - its registered folder (`workspace_path`) exists and contains the root;
 * - that folder does not contain Player One's own state, config home or the
 *   workspace base, so a registration can never open those up;
 * - an agent's Space still has its owner: a deleted agent's folder stays
 *   unregistered, because its delete is the operator's decision to keep or
 *   remove it, not the platform's.
 *
 * Anything else is a genuine fault and stays one, with a remediation that
 * names the folder to register.
 */

import { lstatSync } from "node:fs";
import * as path from "node:path";
import {
  isWithin,
  relativeWithin,
  resolvePlayerOneConfigHome,
  resolvePlayerOneStateDir,
  resolvePlayerOneWorkspaceBase,
} from "../canon/paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { notifyOperatorOfMemorySpace } from "../memory-spaces/operator-notice.js";
import type { Workspace } from "../orchestration/types.js";
import { ensureNamedWorkspaceForLocalPath, getAgentWorkspaceIdSync } from "../workspaces/manager.js";
import { contractFilesPresent, type MemorySystemRow } from "./memory-systems.js";

const log = createSubsystemLogger("memory-spaces");

type ContainerRow = Pick<MemorySystemRow, "slug" | "system_root" | "workspace_path" | "space_kind" | "owner_agent_id">;

export type MemorySpaceContainerRepairPlan =
  | { repairable: true; localPath: string; name: string; description: string }
  | { repairable: false; reason: string; remediation: string };

function isOrdinaryDirectory(value: string): boolean {
  try {
    const stat = lstatSync(value);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function spaceLabel(row: ContainerRow): string {
  return JSON.stringify(row.slug);
}

/**
 * Whether the platform may register the Space's folder itself, and if not,
 * why not in words the operator can act on. Reads the filesystem and the
 * agent registry; writes nothing.
 */
export function planMemorySpaceContainerRepair(row: ContainerRow): MemorySpaceContainerRepairPlan {
  const notInside = `Memory Space ${spaceLabel(row)} is not inside a registered workspace`;
  if (!isOrdinaryDirectory(row.system_root) || !contractFilesPresent(row.system_root)) {
    return {
      repairable: false,
      reason: `${notInside}, and its own folder is missing or no longer holds its contracts.`,
      remediation: "Restore the Memory Space's folder and contracts, or delete the Memory Space, then re-enable Sleep.",
    };
  }
  const container = row.workspace_path?.trim() ?? "";
  if (!container || !isOrdinaryDirectory(container) || relativeWithin(container, row.system_root) === null) {
    return {
      repairable: false,
      reason: `${notInside}, and the folder it is registered under is missing or does not contain it.`,
      remediation: `Register the folder that contains ${row.system_root} as a workspace, then re-enable Sleep for it.`,
    };
  }
  const protectedRoots = [resolvePlayerOneStateDir(), resolvePlayerOneConfigHome(), resolvePlayerOneWorkspaceBase()];
  if (protectedRoots.some((root) => isWithin(container, root))) {
    return {
      repairable: false,
      reason: `${notInside}, and its folder ${container} also holds Player One's own state, so Player One will not register it by itself.`,
      remediation: `Move the Memory Space into a registered workspace, or register a narrower folder that contains ${row.system_root}, then re-enable Sleep for it.`,
    };
  }
  if (row.space_kind === "agent" && row.owner_agent_id && getAgentWorkspaceIdSync(row.owner_agent_id) === null) {
    return {
      repairable: false,
      reason: `${notInside}, and its owner agent ${JSON.stringify(row.owner_agent_id)} no longer exists.`,
      remediation: `Delete the Memory Space if it is no longer needed. To keep it, register the folder ${row.workspace_path} as a workspace, then re-enable Sleep for it.`,
    };
  }
  const name = path.basename(path.resolve(container)) || row.slug;
  return {
    repairable: true,
    localPath: container,
    name,
    description: `Registered by Player One because Memory Space ${spaceLabel(row)} lives here and the folder had no workspace registration.`,
  };
}

/**
 * Register the Space's folder as a workspace when the plan says it is safe,
 * and tell the operator it was done. Returns the workspace, or the plan's
 * refusal. `ensureNamedWorkspaceForLocalPath` finds an existing row for the
 * same folder first, so a repeat or a concurrent repair adds nothing.
 */
export async function repairMemorySpaceContainer(
  row: ContainerRow,
): Promise<{ repaired: true; workspace: Workspace } | { repaired: false; reason: string; remediation: string }> {
  const plan = planMemorySpaceContainerRepair(row);
  if (!plan.repairable) {
    return { repaired: false, reason: plan.reason, remediation: plan.remediation };
  }
  const workspace = await ensureNamedWorkspaceForLocalPath({
    localPath: plan.localPath,
    name: plan.name,
    description: plan.description,
    isManual: true,
    projectLinkMode: "owner-managed",
  });
  log.info(
    `Memory Space ${row.slug}: its folder ${plan.localPath} had no workspace registration; registered it as workspace ${workspace.id}`,
  );
  void notifyOperatorOfMemorySpace({
    message:
      `Player One registered the folder ${plan.localPath} as the workspace "${workspace.name}". ` +
      `Memory Space ${spaceLabel(row)} lives there, and without a registration it could not consolidate. ` +
      "Nothing else changed, and it carries on sleeping.",
    urgency: "fyi",
  });
  return { repaired: true, workspace };
}

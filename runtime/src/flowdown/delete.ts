// Delete a flow: its source folder, its triggers and its project links.
//
// A flow is `flows/<folder>/FLOW.md` in a Workspace, named by the `# Flow:`
// header inside the file rather than by the folder. Deleting one removes that
// folder (the FLOW.md and its sidecars: bindings, review notes, scripts),
// unregisters its triggers, retires its builds and drops its project links.
// Builds and run history stay, as history: a past run still opens, and the
// build cleanup's own rules decide when an artifact goes, but a retired build
// starts nothing (`flow_deleted`), by trigger, by name or by build id.
//
// The folder is never taken from the caller. The caller names the flow; the
// folder is the one the flow listing found, and it is removed through the
// Workspace files layer's tree delete (physical containment, no symlinked
// component, identity revalidated at commit). The checks before it refuse the
// cases where "the flow's folder" is not one flow's alone.

import nodeFs from "node:fs";
import nodePath from "node:path";
import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { isSamePath, relativeWithin } from "../canon/paths.js";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import { deleteLinksForEntity, flowProjectEntityId } from "../projects/store.js";
import { deleteWorkspaceTree, getWorkspaceProtection, protectedPathsWithin } from "../workspaces/files.js";
import { workspaceGet } from "../workspaces/manager.js";
import { retireFlowBuilds } from "./builds/registry.js";
import { parseFlow } from "./lib/parser.js";
import { invalidateWorkspaceIndex } from "./lib/resolver.js";
import { listFlows } from "./list.js";
import { listRuns, NON_TERMINAL_RUN_STATUSES } from "./store/runs.js";
import { unregisterFlowTriggerStatesForFlow } from "./store/trigger-registry.js";

export type FlowDeleteErrorCode =
  | "workspace_not_found"
  | "protected_system_agent"
  | "flow_not_found"
  | "flow_name_ambiguous"
  | "flow_folder_not_deletable"
  | "flow_folder_holds_other_flows"
  | "flow_folder_protected"
  | "flow_running"
  | "flow_changed";

export class FlowDeleteError extends Error {
  constructor(
    readonly code: FlowDeleteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "FlowDeleteError";
  }
}

export interface FlowDeleteResult {
  workspaceId: string;
  flowName: string;
  /** The removed folder, Workspace-relative with forward slashes. */
  path: string;
  /** Entries directly inside the removed folder. */
  entries: number;
  triggersRemoved: number;
  /** Builds retired: kept as history, never started again. */
  buildsRetired: number;
  projectLinksRemoved: number;
  /** Cleanup after the folder went that did not finish; the flow is gone regardless. */
  warnings: string[];
}

/** A flow folder is a handful of files; past this the scan stops and refuses. */
const MAX_SCANNED_ENTRIES = 10_000;

/**
 * Every FLOW.md under a folder, found on disk rather than through the flow
 * listing: the listing skips dot-folders and `scripts/` and drops a FLOW.md
 * with no name, and a recursive delete would take those too. Symlinked
 * folders are not followed (a Dirent for a link is not a directory); a link
 * NAMED FLOW.md still counts. `null` when the folder is too big to vouch for.
 */
function flowFilesWithin(dir: string): string[] | null {
  const found: string[] = [];
  const pending = [dir];
  let seen = 0;
  while (pending.length > 0) {
    const current = pending.pop() as string;
    let entries: nodeFs.Dirent[];
    try {
      entries = nodeFs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_SCANNED_ENTRIES) {
        return null;
      }
      const full = nodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if (entry.name === "FLOW.md") {
        found.push(full);
      }
    }
  }
  return found;
}

export async function deleteFlow(params: { workspaceId: string; flowName: string }): Promise<FlowDeleteResult> {
  const { flowName } = params;
  const workspace = await workspaceGet(params.workspaceId);
  if (!workspace?.localPath) {
    throw new FlowDeleteError("workspace_not_found", `Workspace ${params.workspaceId} not found.`);
  }
  // Same rule as every Workspace file mutation: Engram's workspace is fixed.
  if (workspace.agentId === ENGRAM_AGENT_ID) {
    throw new FlowDeleteError("protected_system_agent", "Engram's agent workspace is fixed.");
  }
  const workspaceId = workspace.id;

  const flows = (await listFlows({ workspaceId, includeUnregisteredTriggers: true })).filter(
    (flow) => flow.workspaceId === workspaceId,
  );
  const matches = flows.filter((flow) => flow.name === flowName);
  if (matches.length === 0) {
    throw new FlowDeleteError("flow_not_found", `No flow "${flowName}" in this workspace.`);
  }
  if (matches.length > 1) {
    throw new FlowDeleteError(
      "flow_name_ambiguous",
      `${matches.length} flows in this workspace are called "${flowName}". Delete the one you mean from the workspace's files.`,
    );
  }
  const flow = matches[0];

  // The folder must be a folder of its own under flows/: never flows/ itself
  // (a FLOW.md lying directly in it), never anything outside the Workspace.
  // Split as the platform splits: on POSIX a backslash is a filename
  // character, and splitting on it would name a different folder
  // (`flows/\.` would become `flows/.`, which is flows/ itself).
  const flowDir = nodePath.dirname(flow.path);
  const relative = relativeWithin(workspace.localPath, flowDir);
  const segments = relative === null ? [] : relative.split(nodePath.sep);
  const malformed = segments.some(
    (segment) =>
      segment === "" || segment === "." || segment === ".." || (nodePath.sep === "/" && segment.includes("\\")),
  );
  if (relative === null || segments[0] !== "flows" || segments.length < 2 || malformed) {
    throw new FlowDeleteError(
      "flow_folder_not_deletable",
      `"${flowName}" does not sit in a folder of its own under flows/, so it cannot be deleted from here. Delete its file from the workspace's files.`,
    );
  }
  const folder = segments.join("/");
  // The folder named to the files layer must be the folder the listing found.
  if (!isSamePath(nodePath.join(workspace.localPath, ...segments), flowDir)) {
    throw new FlowDeleteError("flow_folder_not_deletable", `"${flowName}"'s folder could not be named safely.`);
  }

  // A folder holding another FLOW.md is not this flow's alone, whether or not
  // the listing shows that file.
  const assertOnlyThisFlow = () => {
    const files = flowFilesWithin(flowDir);
    if (files === null) {
      throw new FlowDeleteError(
        "flow_folder_not_deletable",
        `"${folder}" holds more than ${MAX_SCANNED_ENTRIES} entries, too many to check before deleting. Delete it from the workspace's files.`,
      );
    }
    const others = files.filter((file) => !isSamePath(file, flow.path));
    if (others.length > 0) {
      const names = others.map((file) =>
        (relativeWithin(workspace.localPath, file) ?? file).split(nodePath.sep).join("/"),
      );
      throw new FlowDeleteError(
        "flow_folder_holds_other_flows",
        `"${folder}" also holds ${names.join(", ")}, so deleting it would delete ${others.length === 1 ? "that flow" : "those flows"} too.`,
      );
    }
  };
  assertOnlyThisFlow();

  if (protectedPathsWithin(getWorkspaceProtection(workspace), folder).length > 0) {
    throw new FlowDeleteError("flow_folder_protected", `"${folder}" contains protected files and cannot be deleted.`);
  }

  // A live run is the operator's to stop first; a delete never stops one.
  const assertNotRunning = () => {
    const live = listRuns({ workspaceId, flowName, status: [...NON_TERMINAL_RUN_STATUSES], limit: 1 });
    if (live.length > 0) {
      throw new FlowDeleteError(
        "flow_running",
        `"${flowName}" has a run in progress. Stop its runs first, then delete it.`,
      );
    }
  };
  assertNotRunning();

  // Asked again at the files layer's commit boundary, after it has resolved
  // the folder: the FLOW.md must still be this flow, the folder must still
  // hold no other, and nothing may have started meanwhile.
  const recheck = () => {
    let content: string;
    try {
      content = nodeFs.readFileSync(flow.path, "utf-8");
    } catch {
      throw new FlowDeleteError(
        "flow_changed",
        `"${flowName}" changed while it was being deleted. Nothing was deleted.`,
      );
    }
    // Still the same flow: it parses to the same name, or -- for a flow the
    // listing could not parse, which it named after its folder -- it still
    // yields no name of its own. A broken flow rewritten into a flow with a
    // different name has changed.
    let name: string | undefined;
    try {
      name = parseFlow(content, "FLOW.md").name || undefined;
    } catch {
      name = undefined;
    }
    const same = flow.parseError ? name === undefined || name === flowName : name === flowName;
    if (!same) {
      throw new FlowDeleteError(
        "flow_changed",
        `"${flowName}" changed while it was being deleted. Nothing was deleted.`,
      );
    }
    assertOnlyThisFlow();
    assertNotRunning();
  };

  // The folder first: if the files layer refuses it (a symlinked component,
  // a folder swapped underneath us), nothing else has changed. A trigger that
  // fires meanwhile is harmless, since a run executes its build, not the source.
  const removed = await deleteWorkspaceTree({ provider: "local", uri: workspace.localPath }, folder, recheck);
  invalidateWorkspaceIndex(workspaceId);
  emitWorkspaceFilesUpdated(workspaceId, { action: "delete", origin: "user", path: removed.path });

  // Then what pointed at it. The listing above carries every declared
  // subscription, tombstoned ones too. Neither failure brings the flow back,
  // so each is reported rather than thrown.
  const warnings: string[] = [];
  let triggersRemoved = 0;
  try {
    triggersRemoved = unregisterFlowTriggerStatesForFlow({ workspaceId, flowName, subscriptions: flow.triggers });
  } catch (error) {
    warnings.push(`triggers: ${error instanceof Error ? error.message : String(error)}`);
  }
  let buildsRetired = 0;
  try {
    buildsRetired = retireFlowBuilds({ workspaceId, flowName });
  } catch (error) {
    warnings.push(`builds: ${error instanceof Error ? error.message : String(error)}`);
  }
  let projectLinksRemoved = 0;
  try {
    projectLinksRemoved = deleteLinksForEntity("flow", flowProjectEntityId(workspaceId, flowName));
  } catch (error) {
    warnings.push(`project_links: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const { forgetFlowVaultPrincipals } = await import("../vault/runtime.js");
    await forgetFlowVaultPrincipals({ workspaceId, flowName });
  } catch (error) {
    warnings.push(`vault: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    workspaceId,
    flowName,
    path: removed.path.replace(/\\/g, "/"),
    entries: removed.entries,
    triggersRemoved,
    buildsRetired,
    projectLinksRemoved,
    warnings,
  };
}

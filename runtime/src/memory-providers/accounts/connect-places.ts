/**
 * Where a memory connected from an account is used, as its connect and its
 * change read the call (section 03): its projects, every project, and its
 * access, checked before anything is written; the places a memory already
 * has, which a connect that names none keeps; whose the registry's row for a
 * space is; and the attach through the one attach path, every refusal asked
 * before the first write.
 */

import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import {
  getGlobalMemoryAccess,
  memorySpaceProjects,
  requireEveryProjectAllowed,
  setGlobalMemoryAccess,
  setMemorySpaceProjects,
  type MemoryLinkPolicy,
} from "../../memory-space-registry/attach.js";
import type { StoredMemorySpace } from "../../memory-space-registry/store.js";
import { getGlobalLink, getProject } from "../../projects/store.js";
import { readStoredMemoryAccount, type StoredMemoryAccount } from "./store.js";
import { requireAddableProvider } from "./views.js";

/** Where a connection is used, checked before anything is written. No
 *  policy: each link keeps its own (a change of places that named no access). */
export type Places = { projects: string[]; everyProject: boolean; linkPolicy?: MemoryLinkPolicy };

export function cleanProjects(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new FoldSourcesError("projects_invalid", "projects is a list of project ids.");
  }
  return [...new Set(value.map((entry: string) => entry.trim()))];
}

function cleanLinkPolicy(value: unknown): MemoryLinkPolicy | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "use") {
    return "use";
  }
  if (value === "update" || value === "manage") {
    return "manage";
  }
  throw new FoldSourcesError("memory_access_invalid", 'The access is "use" or "update".');
}

export function cleanPlaces(
  account: StoredMemoryAccount,
  input: { everyProject?: unknown; access?: unknown },
  projects: string[],
  kept?: Places,
): Places {
  const linkPolicy = cleanLinkPolicy(input.access);
  const provider = requireAddableProvider(account.provider);
  if (linkPolicy === "manage" && !provider.added.takesSaves) {
    throw new FoldSourcesError(
      "memory_takes_no_saves",
      `${provider.name} memories added from an account are searched and read, not saved to. Connect it with access "use".`,
    );
  }
  if (kept) {
    return { ...kept, ...(linkPolicy ? { linkPolicy } : {}) };
  }
  const everyProject = input.everyProject === true;
  if (!everyProject && projects.length === 0) {
    throw new FoldSourcesError(
      "projects_required",
      "A memory is connected to at least one project, or to every project. Name its projects (projects: [<project id>]) or send everyProject: true.",
    );
  }
  const missing = projects.filter((projectId) => !getProject(projectId));
  if (missing.length > 0) {
    throw new FoldSourcesError(
      "project_not_found",
      `No project has the id ${missing.map((id) => JSON.stringify(id)).join(", ")}, so nothing was connected. Find the project's id with project_list.`,
    );
  }
  return { projects, everyProject, ...(linkPolicy ? { linkPolicy } : {}) };
}

/** The places a memory already has, which a connect that names none keeps. */
export function placesOf(row: StoredMemorySpace | null): Places | undefined {
  if (!row) {
    return undefined;
  }
  const projects = memorySpaceProjects(row.id).map((link) => link.projectId);
  const everyProject = getGlobalLink("memory", row.id) !== null;
  return projects.length > 0 || everyProject ? { projects, everyProject } : undefined;
}

/**
 * Whether this account's connect may take the row the registry holds for the
 * space: its own, or one whose account is not here any more (restored, or kept
 * by the migration from an account that was gone), which the connect makes live.
 */
export function takenByConnect(row: StoredMemorySpace, account: StoredMemoryAccount): boolean {
  return (
    row.kind === "connected" && (row.account === account.id || !row.account || !readStoredMemoryAccount(row.account))
  );
}

export function alreadyConnectedElsewhere(row: StoredMemorySpace): FoldSourcesError {
  const holder = row.account ? readStoredMemoryAccount(row.account) : null;
  const named = holder ? `the memory account ${holder.name} (${holder.id})` : "another memory account";
  return new FoldSourcesError(
    "memory_space_already_connected",
    `That space is already connected here from ${named}, and a space is connected once, so nothing was connected. Disconnect it there first, on the Memories page or with memory_accounts action=disconnect source=${row.id}.`,
    { memoryId: row.id, ...(holder ? { account: { id: holder.id, name: holder.name } } : {}) },
  );
}

/**
 * Attaches the space where its connection says, through the one attach path.
 * Every refusal is asked before the first write, so a refused change leaves
 * the connection as it was. In every project it keeps its access there unless
 * the call names one.
 */
export function attachPlaces(id: string, places: Places, confirmGlobalWrite: boolean): void {
  const everyProject = {
    memoryId: id,
    enabled: places.everyProject,
    linkPolicy: places.linkPolicy ?? globalPolicyOf(id) ?? "use",
    confirmGlobalWrite,
  };
  requireEveryProjectAllowed(everyProject);
  setMemorySpaceProjects({
    memoryId: id,
    projectIds: places.projects,
    ...(places.linkPolicy ? { linkPolicy: places.linkPolicy } : {}),
  });
  setGlobalMemoryAccess(everyProject);
}

function globalPolicyOf(id: string): MemoryLinkPolicy | undefined {
  const current = getGlobalMemoryAccess(id);
  return current.enabled ? current.linkPolicy : undefined;
}

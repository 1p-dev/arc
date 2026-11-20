/**
 * Memories connected from an account (section 03): a fold space, or a project
 * on a Fold Community server, connected to projects or to every project, as
 * "Use" or "Use and update". Each is a connected space in the one registry of
 * memory spaces (`memory-space-registry/`), attached through its one attach
 * path like any space. Its provider keeps a Fold source as its own index
 * record, made through the Fold Sources service, which proves the space with
 * the account's key before anything is saved and holds the vault grant.
 */

import { getSource } from "../../context-sources/service.js";
import { findFoldSourceByIdentity } from "../../context-sources/store.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import {
  everyProjectWriteRefusal,
  getGlobalMemoryAccess,
  requireEveryProjectAllowed,
  setGlobalMemoryAccess,
  setMemorySpaceProjects,
  type MemoryLinkPolicy,
} from "../../memory-space-registry/attach.js";
import { listConnectedMemorySpaces } from "../../memory-space-registry/registry.js";
import {
  deleteStoredMemorySpace,
  findStoredMemorySpace,
  saveConnectedMemorySpace,
  setStoredMemorySpaceYes,
} from "../../memory-space-registry/store.js";
import { getProject, deleteLinksForEntity } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { VaultRef } from "../../vault/types.js";
import { SPACE_LEVEL_LABELS, heldOf, levelAtLeast, type SpaceHeld } from "../space-facts.js";
import { requireConnectedMemory, type ConnectedMemoryView } from "./connected.js";
import { listAccountServerSpaces } from "./open.js";
import type { StoredMemoryAccount } from "./store.js";
import { connectRefusal, sourcesReachingSpace } from "./twins.js";
import { requireAddableProvider, requireStoredMemoryAccount } from "./views.js";

export type ConnectMemoryInput = {
  account: unknown;
  /** The space's id at the provider. */
  space: unknown;
  /** What the memory is called here; the space's own title when absent. */
  title?: unknown;
  /** The projects it is connected to. */
  projects?: unknown;
  /** Every project uses it. */
  everyProject?: unknown;
  /** "use" or "update" ("manage", the attach path's word for it, is read the same). */
  access?: unknown;
  /** The caller's yes to "Use and update" in every project, where every agent can then save to it. */
  confirmGlobalWrite?: unknown;
};

/** Where a connection is used, checked before anything is written. No
 *  policy: each link keeps its own (a change of places that named no access). */
type Places = { projects: string[]; everyProject: boolean; linkPolicy?: MemoryLinkPolicy };

function cleanProjects(value: unknown): string[] {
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

function cleanPlaces(
  account: StoredMemoryAccount,
  input: { everyProject?: unknown; access?: unknown },
  projects: string[],
): Places {
  const linkPolicy = cleanLinkPolicy(input.access);
  const provider = requireAddableProvider(account.provider);
  if (linkPolicy === "manage" && !provider.added.takesSaves) {
    throw new FoldSourcesError(
      "memory_takes_no_saves",
      `${provider.name} memories added from an account are searched and read, not saved to. Connect it as "use".`,
    );
  }
  const everyProject = input.everyProject === true;
  if (!everyProject && projects.length === 0) {
    throw new FoldSourcesError("projects_required", "Connect it to at least one project, or to every project.");
  }
  const missing = projects.filter((projectId) => !getProject(projectId));
  if (missing.length > 0) {
    throw new FoldSourcesError("project_not_found", `No project with the id ${missing.join(", ")}.`);
  }
  return { projects, everyProject, ...(linkPolicy ? { linkPolicy } : {}) };
}

/** What the account holds on the space now, from its provider's listing. A
 *  listing that fails leaves it unsaid: the connect's own probe of the space
 *  then refuses with the provider's reason. */
async function spaceHeld(account: StoredMemoryAccount, space: string): Promise<SpaceHeld | undefined> {
  if (!requireAddableProvider(account.provider).spaces.reportsHeld) {
    return undefined;
  }
  const listed = await listAccountServerSpaces(account.id, account).catch(() => []);
  const found = listed.find((entry) => entry.id === space);
  if (!found) {
    return undefined;
  }
  const held = heldOf(found);
  return Object.keys(held).length > 0 ? held : undefined;
}

async function foldSources() {
  const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
  return getFoldSourcesService();
}

/** The memory accounts' own call context: the one that may change a connected memory's index record. */
function ownCall(accountId: string) {
  return { actor: "ui", connectingMemoryOf: accountId } as const;
}

/**
 * Attaches the space where its connection says, through the one attach path.
 * Every refusal is asked before the first write, so a refused change leaves
 * the connection as it was. In every project it keeps its access there unless
 * the call names one.
 */
function attach(id: string, places: Places, confirmGlobalWrite: boolean): void {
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

/** Connects one of an account's spaces as a memory. Connecting the same space
 *  again from the same account updates its connection; a space reached here
 *  some other way, at any address, is refused with the step that clears it. */
export async function connectMemory(input: ConnectMemoryInput): Promise<ConnectedMemoryView> {
  const account = requireStoredMemoryAccount(input.account);
  // Checked before anything is asked of the provider.
  const places = cleanPlaces(account, input, cleanProjects(input.projects));
  const space = typeof input.space === "string" ? input.space.trim() : "";
  if (!space) {
    throw new FoldSourcesError("memory_space_required", "Name the space to connect.");
  }
  const provider = requireAddableProvider(account.provider);
  // Connected once: whatever else reaches this space here, at any address, is
  // named with the step that clears it, and nothing is taken over. The
  // registry holds one row for each provider and space id, so a second
  // account's connect of the same space cannot be written either.
  const other = sourcesReachingSpace(provider.id, space).find((twin) => twin.account?.id !== account.id);
  if (other) {
    throw connectRefusal(other);
  }
  // Asked before anything is made, so a refusal leaves no index record behind.
  const everyProjectRefused = everyProjectWriteRefusal({
    enabled: places.everyProject,
    ...(places.linkPolicy ? { linkPolicy: places.linkPolicy } : {}),
    confirmGlobalWrite: input.confirmGlobalWrite === true,
  });
  if (everyProjectRefused) {
    throw everyProjectRefused;
  }
  const before = findStoredMemorySpace(provider.id, space);
  if (before && before.account !== account.id) {
    throw new FoldSourcesError(
      "memory_space_already_connected",
      "That space is already connected here from another memory account. A space is connected once: disconnect it there first.",
    );
  }
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : space;
  const held = await spaceHeld(account, space);
  if (places.linkPolicy === "manage" && held?.level && !levelAtLeast(held.level, "contribute")) {
    // The provider's access refuses this, not Player One's: say which layer and what would change it.
    throw new FoldSourcesError(
      "memory_level_too_low",
      `The account holds ${SPACE_LEVEL_LABELS[held.level]} on that space at ${provider.name}, which reads but does not add notes. Connect it as "use", or ask the space's admin for Contributor.`,
    );
  }
  const service = await foldSources();
  const sourceBefore = findFoldSourceByIdentity(account.url, space);
  // The provider's index record, with no project link: the space is attached
  // through the registry, never as a source edge beside it.
  const created = await service.create(
    {
      project: DEFAULT_PROJECT_ID,
      displayName: title,
      backend: provider.sourceBackend,
      endpointUrl: account.url,
      foldProjectId: space,
      ...(account.controlUrl ? { controlUrl: account.controlUrl } : {}),
      ...(account.credentialRef ? { credentialRef: account.credentialRef } : {}),
      linkToProject: false,
    },
    // The connect checked what else reaches the space above, so the plain source's own check stands aside.
    ownCall(account.id),
  );
  const sourceId = created.source.id;
  // The id the provider gives the space, as the Fold Sources service proved and
  // stored it: the registry's identity is that, whatever spelling was typed.
  const spaceId = created.source.foldProjectId || space;
  let id = "";
  try {
    const heldBy = findStoredMemorySpace(provider.id, spaceId);
    if (heldBy && heldBy.account !== account.id) {
      throw new FoldSourcesError(
        "memory_space_already_connected",
        "That space is already connected here from another memory account. A space is connected once: disconnect it there first.",
      );
    }
    // Connecting again keeps what the connection already said: the migration's
    // yes, and what was held when the listing says nothing now.
    id = saveConnectedMemorySpace({
      provider: provider.id,
      spaceId,
      title,
      account: account.id,
      ...(held ? { held } : {}),
      indexSource: sourceId,
    });
    attach(id, places, input.confirmGlobalWrite === true);
  } catch (error) {
    if (!before) {
      // A memory half made is taken away whole, so none is left searched
      // without its place; an index record that was there before this call
      // stays.
      if (id) {
        deleteLinksForEntity("memory", id);
        deleteStoredMemorySpace(id);
      }
      if (!sourceBefore) {
        await service
          .delete({ project: DEFAULT_PROJECT_ID, id: sourceId, confirm: sourceId }, ownCall(account.id))
          .catch(() => {});
      }
    }
    throw error;
  }
  return requireConnectedMemory(id);
}

/** Changes where a connected memory is used and whether agents may update it. */
export async function updateMemoryConnection(input: {
  source: unknown;
  projects?: unknown;
  everyProject?: unknown;
  access?: unknown;
  confirmGlobalWrite?: unknown;
}): Promise<ConnectedMemoryView> {
  const current = requireConnectedMemory(input.source);
  const account = requireStoredMemoryAccount(current.account.id);
  const places = cleanPlaces(
    account,
    {
      everyProject: input.everyProject === undefined ? current.everyProject : input.everyProject,
      // No access named: each link keeps its own.
      access: input.access,
    },
    input.projects === undefined ? current.projectIds : cleanProjects(input.projects),
  );
  attach(current.id, places, input.confirmGlobalWrite === true);
  return requireConnectedMemory(current.id);
}

/** Moves every memory connected from an account onto its new key: each index
 *  record links the new vault item and lets go of the old one. */
export async function rekeyAccountMemories(accountId: string, credentialRef: VaultRef): Promise<void> {
  const service = await foldSources();
  for (const space of listConnectedMemorySpaces().filter((entry) => entry.account === accountId)) {
    if (getSource(space.indexSource)) {
      await service.update({ project: DEFAULT_PROJECT_ID, id: space.indexSource, credentialRef }, ownCall(accountId));
    }
  }
}

/** Disconnects a memory: its links, its registry row, its index record and its
 *  grant on the account's key go. Nothing at the provider is touched. */
export async function disconnectMemory(input: unknown): Promise<{ disconnected: string }> {
  const current = requireConnectedMemory(input);
  deleteLinksForEntity("memory", current.id);
  deleteStoredMemorySpace(current.id);
  if (getSource(current.sourceId)) {
    const service = await foldSources();
    await service.delete(
      { project: DEFAULT_PROJECT_ID, id: current.sourceId, confirm: current.sourceId },
      ownCall(current.account.id),
    );
  }
  return { disconnected: current.sourceId };
}

/**
 * Connects a space a copy made, with the migration's yes: its card was the
 * yes for this space, so it is used by itself on an account still only when
 * picked (decision 15), and the yes to using it in every project. As Use and
 * update where the level allows, else Use. Returns its index record's id.
 */
export async function connectMigratedSpace(input: {
  account: StoredMemoryAccount;
  space: string;
  title: string;
  projects: string[];
  everyProject: boolean;
}): Promise<string> {
  const base = {
    account: input.account.id,
    space: input.space,
    title: input.title,
    projects: input.projects,
    everyProject: input.everyProject,
    confirmGlobalWrite: true,
  };
  const memory = await connectMemory({ ...base, access: "update" }).catch((error: unknown) => {
    if (error instanceof FoldSourcesError && error.code === "memory_level_too_low") {
      return connectMemory({ ...base, access: "use" });
    }
    throw error;
  });
  setStoredMemorySpaceYes(memory.id, "migrated");
  return memory.sourceId;
}

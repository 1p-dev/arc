/**
 * Memories connected from an account (section 03): a fold space, or a project
 * on a Fold Community server, connected to projects or to every project, as
 * "Use" or "Use and update". Each is a Fold source made through the Fold
 * Sources service, which proves the space with the account's key before
 * anything is saved, holds the vault grant and links the projects; this
 * module adds what makes it a memory (`connection.ts`) and lists them for the
 * Memories page.
 */

import { listSources } from "../../context-sources/service.js";
import {
  findFoldSourceByIdentity,
  listFoldSourceProjectLinks,
  setFoldSourceMemoryConnection,
} from "../../context-sources/store.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { getProject } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { VaultRef } from "../../vault/types.js";
import { SPACE_LEVEL_LABELS, heldOf, levelAtLeast, type SpaceHeld } from "../space-facts.js";
import type { MemoryProviderId } from "../types.js";
import { listConnectedMemories, requireConnectedMemory, type ConnectedMemoryView } from "./connected.js";
import { isMemoryConnectionAccess, memoryConnectionOf, type MemoryConnection } from "./connection.js";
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
  /** "use" or "update". */
  access?: unknown;
};

const UI = { actor: "ui" } as const;

function cleanProjects(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new FoldSourcesError("projects_invalid", "projects is a list of project ids.");
  }
  return [...new Set(value.map((entry: string) => entry.trim()))];
}

function cleanConnection(
  account: { id: string; provider: MemoryProviderId },
  input: { everyProject?: unknown; access?: unknown },
  projects: readonly string[],
  held: SpaceHeld | undefined,
): MemoryConnection {
  const access = input.access === undefined ? "use" : input.access;
  if (!isMemoryConnectionAccess(access)) {
    throw new FoldSourcesError("memory_access_invalid", 'The access is "use" or "update".');
  }
  const provider = requireAddableProvider(account.provider);
  if (access === "update" && !provider.added.takesSaves) {
    throw new FoldSourcesError(
      "memory_takes_no_saves",
      `${provider.name} memories added from an account are searched and read, not saved to. Connect it as "use".`,
    );
  }
  const everyProject = input.everyProject === true;
  if (!everyProject && projects.length === 0) {
    throw new FoldSourcesError("projects_required", "Connect it to at least one project, or to every project.");
  }
  return { account: account.id, everyProject, access, ...(held ? { held } : {}) };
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

/** Links the source to exactly these projects. */
async function linkProjects(sourceId: string, projects: readonly string[]): Promise<void> {
  const service = await foldSources();
  const current = listFoldSourceProjectLinks(sourceId).map((link) => link.projectId);
  for (const projectId of projects.filter((id) => !current.includes(id))) {
    await service.update({ project: projectId, id: sourceId, linkToProject: true }, UI);
  }
  for (const projectId of current.filter((id) => !projects.includes(id))) {
    await service.update({ project: projectId, id: sourceId, linkToProject: false }, UI);
  }
}

/** Connects one of an account's spaces as a memory. Connecting the same space
 *  again from the same account updates its connection; a space reached here
 *  some other way, at any address, is refused with the step that clears it. */
export async function connectMemory(input: ConnectMemoryInput): Promise<ConnectedMemoryView> {
  const account = requireStoredMemoryAccount(input.account);
  const projects = cleanProjects(input.projects);
  requireKnownProjects(projects);
  // Checked before anything is asked of the provider.
  const checked = cleanConnection(account, input, projects, undefined);
  const space = typeof input.space === "string" ? input.space.trim() : "";
  if (!space) {
    throw new FoldSourcesError("memory_space_required", "Name the space to connect.");
  }
  const provider = requireAddableProvider(account.provider);
  // Connected once: whatever else reaches this space here, at any address, is
  // named with the step that clears it, and nothing is taken over. Two
  // connects of one space from two accounts at the same moment could both
  // pass this; it takes the operator doing both at once, so it is left to the
  // card's doubled-by line to show.
  const twins = sourcesReachingSpace(provider.id, space);
  const other = twins.find((twin) => twin.account?.id !== account.id);
  if (other) {
    throw connectRefusal(other);
  }
  const existing = findFoldSourceByIdentity(account.url, space);
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : space;
  const held = await spaceHeld(account, space);
  if (checked.access === "update" && held?.level && !levelAtLeast(held.level, "contribute")) {
    // The provider's access refuses this, not Player One's: say which layer and what would change it.
    throw new FoldSourcesError(
      "memory_level_too_low",
      `The account holds ${SPACE_LEVEL_LABELS[held.level]} on that space at ${provider.name}, which reads but does not add notes. Connect it as "use", or ask the space's admin for Contributor.`,
    );
  }
  // Connecting again keeps what the connection already said: the migration's yes, and what was held when the listing says nothing now.
  const before = existing ? memoryConnectionOf(existing.config) : null;
  const keptHeld = held ?? before?.held;
  const connection: MemoryConnection = {
    ...checked,
    ...(keptHeld ? { held: keptHeld } : {}),
    ...(before?.yes ? { yes: before.yes } : {}),
  };
  const service = await foldSources();
  // Made with no project link, so nothing searches it until it carries the
  // connection that says which account it is from and where that is used.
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
    { ...UI, connectingMemoryOf: account.id },
  );
  const sourceId = created.source.id;
  try {
    setFoldSourceMemoryConnection(sourceId, connection);
    await linkProjects(sourceId, projects);
  } catch (error) {
    if (!existing) {
      // A memory half made is taken away whole, so none is left searched without its place.
      await service.delete({ project: DEFAULT_PROJECT_ID, id: sourceId, confirm: sourceId }, UI).catch(() => {});
    }
    throw error;
  }
  return requireConnectedMemory(sourceId);
}

/** Every project named exists, before anything is written. */
function requireKnownProjects(projects: readonly string[]): void {
  const missing = projects.filter((projectId) => !getProject(projectId));
  if (missing.length > 0) {
    throw new FoldSourcesError("project_not_found", `No project with the id ${missing.join(", ")}.`);
  }
}

/** Changes where a connected memory is used and whether agents may update it. */
export async function updateMemoryConnection(input: {
  source: unknown;
  projects?: unknown;
  everyProject?: unknown;
  access?: unknown;
}): Promise<ConnectedMemoryView> {
  const current = requireConnectedMemory(input.source);
  const account = requireStoredMemoryAccount(current.account.id);
  const stored = memoryConnectionOf(listSources().find((source) => source.id === current.sourceId)?.config);
  const projects = input.projects === undefined ? current.projectIds : cleanProjects(input.projects);
  requireKnownProjects(projects);
  const connection = cleanConnection(
    account,
    {
      everyProject: input.everyProject === undefined ? current.everyProject : input.everyProject,
      access: input.access === undefined ? current.access : input.access,
    },
    projects,
    stored?.held,
  );
  // What the connection already says beyond its place and access stays: a migrated space's yes.
  setFoldSourceMemoryConnection(current.sourceId, stored?.yes ? { ...connection, yes: stored.yes } : connection);
  await linkProjects(current.sourceId, projects);
  return requireConnectedMemory(current.sourceId);
}

/** Moves every memory connected from an account onto its new key: each source
 *  links the new vault item and lets go of the old one. */
export async function rekeyAccountMemories(accountId: string, credentialRef: VaultRef): Promise<void> {
  const service = await foldSources();
  for (const memory of listConnectedMemories().filter((entry) => entry.account.id === accountId)) {
    await service.update(
      { project: memory.projectIds[0] ?? DEFAULT_PROJECT_ID, id: memory.sourceId, credentialRef },
      UI,
    );
  }
}

/** Disconnects a memory: its Fold source, its project links and its grant on
 *  the account's key go. Nothing at the provider is touched. */
export async function disconnectMemory(sourceId: unknown): Promise<{ disconnected: string }> {
  const current = requireConnectedMemory(sourceId);
  const service = await foldSources();
  await service.delete(
    {
      project: current.projectIds[0] ?? DEFAULT_PROJECT_ID,
      id: current.sourceId,
      confirm: current.sourceId,
    },
    UI,
  );
  return { disconnected: current.sourceId };
}

/**
 * Connects a space a copy made, with the migration's yes: its card was the
 * yes for this space, so it is used by itself on an account still only when
 * picked (decision 15). As Use and update where the level allows, else Use.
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
  };
  const memory = await connectMemory({ ...base, access: "update" }).catch((error: unknown) => {
    if (error instanceof FoldSourcesError && error.code === "memory_level_too_low") {
      return connectMemory({ ...base, access: "use" });
    }
    throw error;
  });
  const stored = memoryConnectionOf(listSources().find((source) => source.id === memory.sourceId)?.config);
  if (stored) {
    setFoldSourceMemoryConnection(memory.sourceId, { ...stored, yes: "migrated" });
  }
  return memory.sourceId;
}

/**
 * Memories connected from an account (section 03): a fold space, or a project
 * on a Fold Community server, connected to projects or to every project, as
 * "Use" or "Use and update". Each is a Fold source made through the Fold
 * Sources service, which proves the space with the account's key before
 * anything is saved, holds the vault grant and links the projects; this
 * module adds what makes it a memory (`connection.ts`) and lists them for the
 * Memories page.
 */

import { listSources, type ContextSource } from "../../context-sources/service.js";
import {
  findFoldSourceByIdentity,
  listFoldSourceProjectLinks,
  setFoldSourceMemoryConnection,
} from "../../context-sources/store.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { RouteMemory } from "../../memory-save/types.js";
import { getProject } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { VaultRef } from "../../vault/types.js";
import { memoryProvider, providerFor } from "../registry.js";
import type { MemoryAccountFacts, MemoryProviderId } from "../types.js";
import { isMemoryConnectionAccess, memoryConnectionOf, type MemoryConnection } from "./connection.js";
import { requireStoredMemoryAccount } from "./service.js";
import type { MemoryAccountPlace } from "./store.js";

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

/** One connected memory, as the Memories page draws its card. */
export type ConnectedMemoryView = MemoryAccountFacts & {
  sourceId: string;
  /** What an agent names it by in a search or a read: `fold:<slug>`. */
  ref: string;
  name: string;
  /** The space's id at the provider. */
  space: string;
  account: { id: string; name: string; place: MemoryAccountPlace; stepOpen: boolean };
  provider: MemoryProviderId;
  providerName: string;
  host: string;
  projectIds: string[];
  everyProject: boolean;
  access: MemoryConnection["access"];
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
  account: { id: string; provider: "fold-community" | "fold-cloud" },
  input: { everyProject?: unknown; access?: unknown },
  projects: readonly string[],
): MemoryConnection {
  const access = input.access === undefined ? "use" : input.access;
  if (!isMemoryConnectionAccess(access)) {
    throw new FoldSourcesError("memory_access_invalid", 'The access is "use" or "update".');
  }
  const facts = memoryProvider(account.provider).added;
  if (access === "update" && !facts?.takesSaves) {
    throw new FoldSourcesError(
      "memory_takes_no_saves",
      `${memoryProvider(account.provider).name} memories on a server you run are searched and read, not saved to. Connect it as "use".`,
    );
  }
  const everyProject = input.everyProject === true;
  if (!everyProject && projects.length === 0) {
    throw new FoldSourcesError("projects_required", "Connect it to at least one project, or to every project.");
  }
  return { account: account.id, everyProject, access };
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
 *  again from the same account updates its connection; a space connected here
 *  some other way is left as it is. */
export async function connectMemory(input: ConnectMemoryInput): Promise<ConnectedMemoryView> {
  const account = requireStoredMemoryAccount(input.account);
  const projects = cleanProjects(input.projects);
  requireKnownProjects(projects);
  const connection = cleanConnection(account, input, projects);
  const space = typeof input.space === "string" ? input.space.trim() : "";
  if (!space) {
    throw new FoldSourcesError("memory_space_required", "Name the space to connect.");
  }
  const existing = findFoldSourceByIdentity(account.url, space);
  if (existing && memoryConnectionOf(existing.config)?.account !== account.id) {
    throw new FoldSourcesError(
      "memory_space_already_connected",
      "That space is already connected here as a Fold Source of its own. Remove it from its projects' Fold Sources first, or change it there.",
    );
  }
  const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : space;
  const provider = memoryProvider(account.provider);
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
    UI,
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
  const projects = input.projects === undefined ? current.projectIds : cleanProjects(input.projects);
  requireKnownProjects(projects);
  const connection = cleanConnection(
    account,
    {
      everyProject: input.everyProject === undefined ? current.everyProject : input.everyProject,
      access: input.access === undefined ? current.access : input.access,
    },
    projects,
  );
  setFoldSourceMemoryConnection(current.sourceId, connection);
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
    { project: current.projectIds[0] ?? DEFAULT_PROJECT_ID, id: current.sourceId, confirm: current.sourceId },
    UI,
  );
  return { disconnected: current.sourceId };
}

function viewOf(source: ContextSource, connection: MemoryConnection): ConnectedMemoryView | null {
  let account;
  try {
    account = requireStoredMemoryAccount(connection.account);
  } catch {
    return null;
  }
  const provider = providerFor(source);
  const facts = provider.added;
  if (!facts) {
    return null;
  }
  const slug =
    typeof (source.config as { slug?: unknown }).slug === "string"
      ? (source.config as { slug: string }).slug
      : source.id;
  const { connect: _connect, ...accountFacts } = facts;
  let host = account.url;
  try {
    host = new URL(account.url).host;
  } catch {
    // Shown as stored.
  }
  return {
    ...accountFacts,
    sourceId: source.id,
    ref: `fold:${slug}`,
    name: source.name,
    space: source.foldProjectId ?? slug,
    account: { id: account.id, name: account.name, place: account.place, stepOpen: !account.confirmed },
    provider: provider.id,
    providerName: provider.name,
    host,
    projectIds: listFoldSourceProjectLinks(source.id).map((link) => link.projectId),
    everyProject: connection.everyProject,
    access: connection.access,
  };
}

/** Every memory connected from an account, for the Memories page. */
export function listConnectedMemories(): ConnectedMemoryView[] {
  return listSources().flatMap((source) => {
    const connection = memoryConnectionOf(source.config);
    return connection ? (viewOf(source, connection) ?? []) : [];
  });
}

function requireConnectedMemory(sourceId: unknown): ConnectedMemoryView {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  const memory = listConnectedMemories().find((entry) => entry.sourceId === id);
  if (!memory) {
    throw new FoldSourcesError("memory_not_found", "That connected memory was not found.");
  }
  return memory;
}

/**
 * The connected memories a save from this agent in this project may go to:
 * connected as "Use and update" to the project or to every project, on an
 * account used automatically (one set to "only when you pick it" is not
 * offered), kept by a provider that declares how it takes saves, and never
 * for a sandboxed agent. `save_memory`'s route orders them with the Memory
 * Spaces and names each one's system once.
 */
export async function connectedSaveMemories(
  agentId: string | undefined,
  projectId: string | undefined,
): Promise<RouteMemory[]> {
  if (!agentId || !projectId) {
    return [];
  }
  const { agentHasLocalResourcePrincipal } = await import("../../agents/policy/local-resource-principal.js");
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return [];
  }
  return listConnectedMemories().flatMap((memory): RouteMemory[] => {
    const save = memoryProvider(memory.provider).save;
    const reaches = memory.everyProject || memory.projectIds.includes(projectId);
    if (!save || !memory.takesSaves || memory.access !== "update" || memory.account.place !== "automatic" || !reaches) {
      return [];
    }
    return [
      {
        space: memory.sourceId,
        description: `${memory.name}, kept at ${memory.providerName}`,
        system: save,
        everyProject: memory.everyProject,
      },
    ];
  });
}

/**
 * Memories connected from an account (section 03): a fold space, or a project
 * on a Fold Community server, connected to projects or to every project, as
 * "Use" or "Use and update". Each is a connected space in the one registry of
 * memory spaces (`memory-space-registry/`), attached through its one attach
 * path like any space. Its provider keeps a Fold source as its own index
 * record, made through the Fold Sources service, which proves the space with
 * the account's key before anything is saved and holds the vault grant.
 *
 * A Fold Community project its account lists with a git repository is a
 * repository space (section 10, "Three kinds"): the connect reads that from
 * the listing and records the repository, so the agent tool and the pages,
 * which all connect through here, make the same kind of the same project. A
 * listing that does not say, because it failed or does not name the project,
 * refuses the connect and writes nothing (Frank, 2026-11-20), since a
 * repository connected as a plain project would join every search.
 */

import { getSource, listSources } from "../../context-sources/service.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { manageRefusal } from "../../memory-space-registry/access-cap.js";
import { everyProjectWriteRefusal, memorySpaceProjects } from "../../memory-space-registry/attach.js";
import { quotedInput } from "../../memory-space-registry/refusal.js";
import { listConnectedMemorySpaces } from "../../memory-space-registry/registry.js";
import {
  deleteStoredMemorySpace,
  findStoredMemorySpace,
  putBackStoredMemorySpace,
  readStoredMemorySpace,
  saveConnectedMemorySpace,
  setStoredMemorySpaceYes,
  type StoredMemorySpace,
} from "../../memory-space-registry/store.js";
import { deleteLinksForEntity, getGlobalLink } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { VaultRef } from "../../vault/types.js";
import type { RepositoryFacts } from "../repository-facts.js";
import type { AccountSpace } from "../space-facts.js";
import {
  alreadyConnectedElsewhere,
  attachPlaces,
  cleanPlaces,
  cleanProjects,
  placesOf,
  takenByConnect,
} from "./connect-places.js";
import { oneConnectAtATime, provenSpace, type ProvenSpace } from "./connect-space.js";
import { requireConnectAgainMemory, requireConnectedMemory, type ConnectedMemoryView } from "./connected.js";
import { heldNow } from "./held-now.js";
import { indexRecordIsTheMemorys } from "./index-record.js";
import { applyMemoryKnowledgeSetting, knowledgeSettingOf } from "./memory-setting.js";
import { listAccountServerSpaces } from "./open.js";
import type { StoredMemoryAccount } from "./store.js";
import { connectRefusal, sourcesReachingSpace } from "./twins.js";
import { hostOf, requireAddableProvider, requireStoredMemoryAccount } from "./views.js";

const log = createSubsystemLogger("memory-accounts");

export type ConnectMemoryInput = {
  account: unknown;
  /** The space's id at the provider. */
  space: unknown;
  /** The space's title as its provider lists it (the pages send the listed one); when absent, the provider's
   *  title already recorded, else what the call named the space by. A local title shown over it is
   *  `memory-space-registry/space-title.ts`'s. */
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

/** The space as its provider lists it now, or that the listing did not answer. */
async function listedSpace(
  account: StoredMemoryAccount,
  space: string,
): Promise<{ answered: true; space: AccountSpace | undefined } | { answered: false }> {
  try {
    const listed = await listAccountServerSpaces(account.id, account);
    return { answered: true, space: listed.find((entry) => entry.id.toLowerCase() === space.toLowerCase()) };
  } catch {
    return { answered: false };
  }
}

/**
 * The refusal when a provider whose listing says which spaces index a git
 * repository did not list this one: the kind to make is unknown. A provider
 * that names no repositories connects without its listing, and the source's
 * own probe of the space refuses with the provider's reason.
 */
function repositoryUnsaid(
  provider: { name: string; spaces: { noun: { many: string } } },
  account: StoredMemoryAccount,
  space: string,
  answered: boolean,
): FoldSourcesError {
  const asked = `Arc asked ${provider.name} at ${hostOf(account.url)} for the ${provider.spaces.noun.many} this account reaches, to tell whether ${quotedInput(space)} indexes a git repository`;
  return new FoldSourcesError(
    "memory_space_kind_unread",
    answered
      ? `${asked}, and the list does not name it, so nothing was connected. Check its id with memory_accounts action=spaces, or try again in a minute.`
      : `${asked}, and the list did not come back, so nothing was connected. Try again in a minute.`,
  );
}

/**
 * The repository the space indexes, for a provider whose listing says which
 * spaces index one (Frank, 2026-11-20): read from the listing now, or the
 * row's own when the listing gives no facts that read, since a repository
 * space is never turned back into a plain one. A listing that fails or does
 * not name the space refuses the connect, before anything is written.
 */
async function repositoryNow(
  provider: { name: string; spaces: { noun: { many: string }; namesRepositories: boolean } },
  account: StoredMemoryAccount,
  proven: ProvenSpace,
  typed: StoredMemorySpace | null,
): Promise<RepositoryFacts | undefined> {
  if (!provider.spaces.namesRepositories) {
    return undefined;
  }
  const listing = await listedSpace(account, proven.id);
  const listed = listing.answered ? listing.space : undefined;
  if (!listed) {
    throw repositoryUnsaid(provider, account, proven.named, listing.answered);
  }
  return listed.repository ?? typed?.repository;
}

async function foldSources() {
  const { getFoldSourcesService } = await import("../../knowledge/fold-sources/default-service.js");
  return getFoldSourcesService();
}

/** The memory accounts' own call context: the one that may change this connected memory's index record. */
function ownCall(accountId: string, indexRecord?: string | null) {
  return { actor: "ui", connectingMemoryOf: accountId, ...(indexRecord ? { memoryIndexRecord: indexRecord } : {}) };
}

/**
 * Connects one of an account's spaces as a memory. Connecting the same space
 * again from the same account updates its connection, and connects again one
 * kept with no index record (restored from a full backup) or whose account is
 * gone; a call that names no places keeps the places it had. A space reached
 * here some other way, at any address, is refused with the step that clears it.
 */
export async function connectMemory(input: ConnectMemoryInput): Promise<ConnectedMemoryView> {
  const account = requireStoredMemoryAccount(input.account);
  // The id the provider gives the space, before anything compares it.
  const proven = await provenSpace(account, input.space);
  return oneConnectAtATime(account.provider, proven.id, () => connectProvenSpace(input, account, proven));
}

async function connectProvenSpace(
  input: ConnectMemoryInput,
  account: StoredMemoryAccount,
  proven: ProvenSpace,
): Promise<ConnectedMemoryView> {
  const { provider, space, typed, ownRecord, places, namesNoPlaces, title, held, repository } = await connectChecks(
    input,
    account,
    proven,
  );
  const service = await foldSources();
  // What this call makes is all a refusal after it takes away: a source that
  // was already someone's stays as it was.
  const manualBefore = new Set(listSources().flatMap((source) => (source.isManual ? [source.id] : [])));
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
    // The connect checked what else reaches the space above, so the plain
    // source's own check stands aside; the create asks again that it takes no
    // source but this memory's own record.
    ownCall(account.id, ownRecord),
  );
  const sourceId = created.source.id;
  // The id the provider gives the space, as the Fold Sources service proved and
  // stored it: the registry's identity is that, whatever spelling was typed.
  const spaceId = (created.source.foldProjectId || space).toLowerCase();
  let saved: ReturnType<typeof saveConnectedMemorySpace> | undefined;
  try {
    const proved = findStoredMemorySpace(provider.id, spaceId);
    if (proved && !takenByConnect(proved, account)) {
      throw alreadyConnectedElsewhere(proved);
    }
    const placesNow =
      proved?.id === typed?.id
        ? places
        : cleanPlaces(input, places.projects, namesNoPlaces ? placesOf(proved) : undefined);
    // Connecting again keeps the migration's yes. What is held is what the
    // listing says now: a level it does not say is unknown, never the old one.
    saved = saveConnectedMemorySpace({
      provider: provider.id,
      spaceId,
      title,
      account: account.id,
      ...(held !== undefined ? { held } : {}),
      ...(repository ? { repository } : {}),
      indexSource: sourceId,
      // A record this connect made is the memory's to delete later; one taken again keeps what the row said.
      ...(manualBefore.has(sourceId) ? {} : { indexMade: sourceId }),
    });
    attachPlaces(saved.id, placesNow, input.confirmGlobalWrite === true);
  } catch (error) {
    // A memory half made is taken away whole, so none is left searched
    // without its place; a memory that was here before is put back as it was.
    if (saved?.created) {
      deleteLinksForEntity("memory", saved.id);
      deleteStoredMemorySpace(saved.id);
    } else if (saved?.before) {
      putBackStoredMemorySpace(saved.before);
    }
    if (!manualBefore.has(sourceId)) {
      await service
        .delete({ project: DEFAULT_PROJECT_ID, id: sourceId, confirm: sourceId }, ownCall(account.id, sourceId))
        .catch((cleanup: unknown) =>
          log.warn(
            `evt=memory_connect_cleanup_failed source=${sourceId} error=${cleanup instanceof Error ? cleanup.name : "unknown"}`,
          ),
        );
    }
    throw error;
  }
  await retireOldIndexRecord(saved.before, sourceId, account.id);
  return requireConnectedMemory(saved.id);
}

/**
 * Every refusal a connect can give before it asks the provider to prove the
 * space or writes anything: the account, the space, whose row the registry
 * holds for it, its places, what else reaches it, every project's yes, and the
 * provider's access cap on what the account holds there.
 */
async function connectChecks(input: ConnectMemoryInput, account: StoredMemoryAccount, proven: ProvenSpace) {
  const space = proven.id;
  const provider = requireAddableProvider(account.provider);
  // The registry's row for the space, by the id its provider gives it
  // (compared lower-cased); looked up again once the source has proved it.
  const typed = findStoredMemorySpace(provider.id, space);
  if (typed && !takenByConnect(typed, account)) {
    throw alreadyConnectedElsewhere(typed);
  }
  const namesNoPlaces = input.projects === undefined && input.everyProject === undefined;
  // Checked before anything is asked of the provider.
  const places = cleanPlaces(input, cleanProjects(input.projects), namesNoPlaces ? placesOf(typed) : undefined);
  // Connected once: whatever else reaches this space here, at any address, is
  // named with the step that clears it, and nothing is taken over. The row's
  // own index record is that memory, not another way to it, while no project
  // links it as a source of its own.
  const ownRecord = typed && indexRecordIsTheMemorys(typed, typed.indexSource) ? typed.indexSource : null;
  const other = sourcesReachingSpace(provider.id, space).find((twin) => twin.sourceId !== ownRecord);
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
  // The title a connect records is the provider's, as listed; a local title set here stays shown over it.
  const typedProviderTitle = typed?.titleFrom === "local" ? typed.providerTitle : typed?.title;
  const title =
    typeof input.title === "string" && input.title.trim() ? input.title.trim() : (typedProviderTitle ?? proven.named);
  const repository = await repositoryNow(provider, account, proven, typed);
  const held = await heldNow(account, space, typed, Date.now());
  // The provider's access refuses this, not Player One's: the cap says which layer and what would change it.
  const wantsManage =
    places.linkPolicy === "manage" ||
    (places.linkPolicy === undefined &&
      typed !== null &&
      (memorySpaceProjects(typed.id).some((link) => link.linkPolicy === "manage") ||
        getGlobalLink("memory", typed.id)?.access === "manage"));
  const capRefused = wantsManage
    ? manageRefusal({
        kind: repository ? "repository" : "connected",
        id: typed?.id ?? "",
        provider: provider.id,
        ...(held ? { held } : {}),
      })
    : null;
  if (capRefused) {
    throw capRefused;
  }
  return { provider, space, typed, ownRecord, places, namesNoPlaces, title, held, repository };
}

/** A memory connected again from another address keeps one index record: the
 *  old one goes once the new one holds, if it is still the memory's own. */
async function retireOldIndexRecord(
  before: StoredMemorySpace | null,
  sourceId: string,
  accountId: string,
): Promise<void> {
  const old = before?.indexSource ?? null;
  if (!old || old === sourceId || !getSource(old)) {
    return;
  }
  if (!indexRecordIsTheMemorys(before, old)) {
    log.warn(`evt=memory_old_index_record_kept source=${old} reason=not_the_memorys`);
    return;
  }
  const service = await foldSources();
  await service
    .delete({ project: DEFAULT_PROJECT_ID, id: old, confirm: old }, ownCall(accountId, old))
    .catch((error: unknown) =>
      log.warn(
        `evt=memory_old_index_record_kept source=${old} error=${error instanceof Error ? error.name : "unknown"}`,
      ),
    );
}

/**
 * Changes where a connected memory is used and whether agents may update it,
 * and, for one project, its knowledge setting there: how that project's
 * searches use it, whether its sub-projects get it, and the access it takes
 * from a project above. The pages and the main agent's `memory_accounts` are
 * the only ways to change these for a connected memory: `context_connections`
 * refuses them to every other caller.
 */
export async function updateMemoryConnection(input: {
  source: unknown;
  projects?: unknown;
  everyProject?: unknown;
  access?: unknown;
  confirmGlobalWrite?: unknown;
  project?: unknown;
  searchMode?: unknown;
  passOn?: unknown;
  inheritedAccess?: unknown;
}): Promise<ConnectedMemoryView> {
  const current = requireConnectedMemory(input.source);
  // Its account is still here: a memory whose account went is connected again, not changed.
  requireStoredMemoryAccount(current.account.id);
  const setting = knowledgeSettingOf(input);
  const changesPlaces = input.projects !== undefined || input.everyProject !== undefined || input.access !== undefined;
  if (changesPlaces || !setting) {
    const places = cleanPlaces(
      {
        everyProject: input.everyProject === undefined ? current.everyProject : input.everyProject,
        // No access named: each link keeps its own.
        access: input.access,
      },
      input.projects === undefined ? current.projectIds : cleanProjects(input.projects),
    );
    attachPlaces(current.id, places, input.confirmGlobalWrite === true);
  }
  if (setting) {
    await applyMemoryKnowledgeSetting(current.id, setting);
  }
  return requireConnectedMemory(current.id);
}

/** Moves every memory connected from an account onto its new key: each index
 *  record links the new vault item and lets go of the old one. */
export async function rekeyAccountMemories(accountId: string, credentialRef: VaultRef): Promise<void> {
  const service = await foldSources();
  for (const space of listConnectedMemorySpaces().filter((entry) => entry.account === accountId)) {
    if (getSource(space.indexSource)) {
      await service.update(
        { project: DEFAULT_PROJECT_ID, id: space.indexSource, credentialRef },
        ownCall(accountId, space.indexSource),
      );
    }
  }
}

/** Disconnects a memory: its links, its registry row, its index record and its
 *  grant on the account's key go. Nothing at the provider is touched. A memory
 *  kept to be connected again goes the same way, with what it has. A source
 *  the instance did not make for this memory, or that projects link as a
 *  source of their own, stays as it is: only the memory goes. */
export async function disconnectMemory(input: unknown): Promise<{ disconnected: string }> {
  let memory: { id: string; sourceId: string | null; accountId: string | null };
  try {
    const current = requireConnectedMemory(input);
    memory = { id: current.id, sourceId: current.sourceId, accountId: current.account.id };
  } catch (error) {
    const waiting = requireConnectAgainMemory(input, error);
    memory = { id: waiting.id, sourceId: waiting.indexSource, accountId: waiting.account };
  }
  // Read before the row goes: whether its index record is the memory's own to delete.
  const ownRecord = indexRecordIsTheMemorys(readStoredMemorySpace(memory.id), memory.sourceId);
  deleteLinksForEntity("memory", memory.id);
  deleteStoredMemorySpace(memory.id);
  if (memory.sourceId && getSource(memory.sourceId)) {
    if (!ownRecord) {
      log.warn(`evt=memory_disconnect_source_kept source=${memory.sourceId} memory=${memory.id}`);
      return { disconnected: memory.sourceId };
    }
    const service = await foldSources();
    await service.delete(
      { project: DEFAULT_PROJECT_ID, id: memory.sourceId, confirm: memory.sourceId },
      ownCall(memory.accountId ?? "", memory.sourceId),
    );
  }
  return { disconnected: memory.sourceId ?? memory.id };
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
    // The provider's access caps it at use: connected as use, as the card said it would be.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "memory_level_too_low" || code === "memory_level_unknown") {
      return connectMemory({ ...base, access: "use" });
    }
    throw error;
  });
  setStoredMemorySpaceYes(memory.id, "migrated");
  return memory.sourceId;
}

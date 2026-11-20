/**
 * A connected memory's index record (section 10, "One registry"): the Fold
 * source its provider keeps for the space, holding the address, the backend
 * and the account's key. It belongs to no project, so the memory provider
 * writes it here and never through the Fold Sources service, which is for
 * project-scoped plain sources and links a key only within the caller's
 * project: an account whose key was captured in a project chat added fine,
 * and every connect from it was then refused, "credentialRef belongs to a
 * different project" (Frank, 2026-11-20). The plain Fold Sources project
 * check stays as it is for every plain source.
 *
 * The record is granted the account's own key, read from the account's row,
 * as adding the account granted the account: with no project check, and never
 * a key a caller names. `writeIndexRecord` is the one writer, for a connect, a
 * connect again, a connect from another address and a key change;
 * `removeIndexRecord` the one remover, for a disconnect, an old record retired
 * and a connect taken back.
 *
 * What marks the row as the memory's, so every plain-source path refuses it,
 * is the registry row naming it as its index record (`connectedIndexSourceIds`).
 * The row is written and that registry row saved with nothing awaited between,
 * so no other call ever sees the row unmarked.
 */

import { randomUUID } from "node:crypto";
import { LEGACY_MANUAL_FOLD_ID_PREFIX } from "../../canon/memory-space-ref-legacy.js";
import { clearFoldSourceClientCache } from "../../context-sources/service.js";
import {
  deleteManualFoldSource,
  findFoldSourceByIdentity,
  getFoldSource,
  putBackMemoryIndexRecord,
  writeMemoryIndexRecord,
  type FoldSource,
} from "../../context-sources/store.js";
import {
  cleanFoldSourceBackend,
  cleanFoldSpaceId,
  requireFoldSpaceCredential,
  type FoldSourceBackend,
} from "../../knowledge/fold-sources/fold-space.js";
import { openFoldSourceSpace } from "../../knowledge/fold-sources/probe.js";
import { foldSourceStoreInput } from "../../knowledge/fold-sources/store-input.js";
import {
  FOLD_PROJECT_UUID_RE,
  FoldSourcesError,
  optionalFoldSourceCredentialRef,
} from "../../knowledge/fold-sources/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { deleteKnowledgeSettingsForItem } from "../../projects/knowledge-settings.js";
import type { VaultRef } from "../../vault/types.js";
import type { MemoryProviderId } from "../types.js";
import { readStoredMemoryAccount } from "./store.js";
import { connectRefusal, sourcesReachingSpace } from "./twins.js";
import { requireAddableProvider, requireStoredMemoryAccount } from "./views.js";

const log = createSubsystemLogger("memory-accounts");

/** The longest name a Fold source row takes, as the Fold Sources service caps it. */
const RECORD_NAME_MAX = 120;

export type IndexRecordTarget = {
  /** The account whose key the record is granted, as its row holds it now. */
  accountId: string;
  /** The id the account's provider gives the space (`connect-space.ts`). */
  space: string;
  title: string;
  /** The memory's own record, the one source on the space this write may
   *  rewrite (`index-record.ts`); anything else there refuses it. */
  ownRecord: string | null;
  /** A key change: it rewrites the memory's own record and never makes one,
   *  since nothing would register a new one. Absent for a connect. */
  rewriteOnly?: boolean;
};

export type WrittenIndexRecord = {
  sourceId: string;
  /** The id the provider gives the space, as the record keeps it. */
  spaceId: string;
  /** This write made the record; false when it rewrote the memory's own. */
  made: boolean;
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function spaceIdFor(backend: FoldSourceBackend, space: string): string {
  if (backend === "fold-spaces") {
    return cleanFoldSpaceId(space);
  }
  // Fold's ids are lower-case; a slug was asked of the server before this (`connect-space.ts`).
  const id = space.trim().toLowerCase();
  if (!FOLD_PROJECT_UUID_RE.test(id)) {
    throw new FoldSourcesError(
      "fold_project_id_invalid",
      "A Fold Community project is connected by its id, as memory_accounts action=spaces lists it.",
    );
  }
  return id;
}

function keyOf(source: FoldSource): VaultRef | undefined {
  try {
    return optionalFoldSourceCredentialRef((source.config as Record<string, unknown>).credentialRef);
  } catch {
    return undefined;
  }
}

function sameKey(left: VaultRef | undefined, right: VaultRef | undefined): boolean {
  return left?.source === right?.source && left?.provider === right?.provider && left?.id === right?.id;
}

/** The refusal when something other than the memory's own record holds the space here, or a
 *  rewrite found its record gone. */
function heldRefusal(provider: MemoryProviderId, spaceId: string, holder: FoldSource | null): FoldSourcesError {
  const twin = holder
    ? sourcesReachingSpace(provider, spaceId).find((entry) => entry.sourceId === holder.id)
    : undefined;
  if (twin) {
    return connectRefusal(twin);
  }
  return holder
    ? new FoldSourcesError(
        "memory_space_already_connected",
        `That space is already reached here by the Fold source ${holder.name} (${holder.id}), so nothing was connected or changed. A space is connected once: remove that source first, then connect the space again.`,
        { sourceId: holder.id },
      )
    : new FoldSourcesError(
        "memory_space_already_connected",
        "The memory's index record changed while it was being connected, so nothing was connected or changed. Try again.",
      );
}

/** The refusal when a key change finds no record of the memory's own at its account's address: it makes none. */
function noOwnRecordRefusal(): FoldSourcesError {
  return new FoldSourcesError(
    "memory_index_record_not_here",
    "The memory has no index record of its own at its account's address, so its key was not changed and nothing was made. Connect it again from its account.",
  );
}

/** Refuses when the account went, or was given another key, while the record was proved: the record links nothing then. */
function requireKeyUnchanged(accountId: string, key: VaultRef | undefined): void {
  const now = readStoredMemoryAccount(accountId);
  if (!now || !sameKey(now.credentialRef, key)) {
    throw new FoldSourcesError(
      "memory_account_changed",
      "The memory account was removed or given another key while this was being connected, so nothing was connected. Try again.",
    );
  }
}

async function takeBackGrant(sourceId: string, key: VaultRef | undefined, created: boolean): Promise<void> {
  if (!key || !created) {
    return;
  }
  const { revokeFoldSourceCredentialGrant } = await import("../../knowledge/fold-source-credentials.js");
  await revokeFoldSourceCredentialGrant(sourceId, key).catch((error: unknown) =>
    log.warn(`evt=memory_index_record_grant_kept source=${sourceId} error=${errorName(error)}`),
  );
}

/** The record's row and what was set for it as a source; its grant is the caller's. */
function removeRow(sourceId: string): void {
  deleteManualFoldSource(sourceId);
  if (!getFoldSource(sourceId)) {
    // A pass-on or inherited-access setting goes with the source it was for.
    deleteKnowledgeSettingsForItem("source", sourceId);
  }
}

/**
 * Makes the space's index record, or rewrites the memory's own, with the
 * account's key, then runs `register` at once: the registry's row for the
 * memory, which must not await. A refusal anywhere, `register`'s included,
 * leaves no record this call made and no grant it gave, and the memory's own
 * record as it was.
 */
export async function writeIndexRecord<T>(
  target: IndexRecordTarget,
  register: (record: WrittenIndexRecord) => T,
): Promise<{ record: WrittenIndexRecord; registered: T }> {
  const account = requireStoredMemoryAccount(target.accountId);
  const provider = requireAddableProvider(account.provider);
  const backend = cleanFoldSourceBackend(provider.sourceBackend);
  const spaceId = spaceIdFor(backend, target.space);
  const holder = findFoldSourceByIdentity(account.url, spaceId);
  const own = holder && target.ownRecord !== null && holder.id === target.ownRecord ? holder : null;
  if (holder && !own) {
    throw heldRefusal(provider.id, spaceId, holder);
  }
  if (!own && target.rewriteOnly) {
    throw noOwnRecordRefusal();
  }
  const sourceId = own?.id ?? `${LEGACY_MANUAL_FOLD_ID_PREFIX}${randomUUID()}`;
  // The account's own key, as its row holds it: never one a caller names.
  const key = account.credentialRef;
  if (backend === "fold-spaces") {
    requireFoldSpaceCredential(key);
  }
  // The vault keeps one grant per record and key, not a count: `granted` says
  // this call made it, so a refusal takes back only a grant nothing else had.
  // That holds because every write of a record runs in its space's connect
  // queue (`oneConnectAtATime`): no other write can find this grant made and
  // rely on it before this call takes it back.
  let granted = false;
  let opened: Awaited<ReturnType<typeof openFoldSourceSpace>>;
  try {
    if (key) {
      // As adding the account granted the account: no project, since the record belongs to none.
      const { linkFoldSourceCredential } = await import("../../knowledge/fold-source-credentials.js");
      ({ grantCreated: granted } = await linkFoldSourceCredential(sourceId, key));
    }
    // Proved with the record's own grant, as search will open it.
    opened = await openFoldSourceSpace({
      backend,
      sourceId,
      endpointUrl: account.url,
      foldProjectId: spaceId,
      credentialRef: key,
    });
    requireKeyUnchanged(account.id, key);
  } catch (error) {
    await takeBackGrant(sourceId, key, granted);
    throw error;
  }
  const record: WrittenIndexRecord = { sourceId, spaceId, made: own === null };
  // What takes the write back if the registry's step refuses: a record this
  // call made goes, and the memory's own is put back as it was, with the key
  // its grant still opens.
  let undo: (() => void) | null = null;
  let registered: T;
  try {
    // Nothing is awaited from here to the registry's row.
    const written = writeMemoryIndexRecord({
      ...foldSourceStoreInput({
        id: sourceId,
        displayName: target.title.trim().slice(0, RECORD_NAME_MAX) || spaceId,
        endpointUrl: account.url,
        foldProjectId: spaceId,
        slug: opened.slug,
        provider: opened.provider,
        rootPath: opened.rootPath,
        credentialRef: key,
        ...(backend === "fold-spaces"
          ? { backend, ...(account.controlUrl ? { controlUrl: account.controlUrl } : {}) }
          : {}),
      }),
      rewrite: own !== null,
    });
    if ("heldBy" in written) {
      throw heldRefusal(provider.id, spaceId, written.heldBy);
    }
    const asItWas = written.before;
    undo = asItWas ? () => putBackMemoryIndexRecord(asItWas) : () => removeRow(sourceId);
    clearFoldSourceClientCache(sourceId);
    registered = register(record);
  } catch (error) {
    undo?.();
    clearFoldSourceClientCache(sourceId);
    await takeBackGrant(sourceId, key, granted);
    throw error;
  }
  const before = own ? keyOf(own) : undefined;
  if (own && key && !sameKey(key, before)) {
    // The key the record held before goes once the new one holds.
    const credentials = await import("../../knowledge/fold-source-credentials.js");
    await (
      before
        ? credentials.revokeFoldSourceCredentialGrant(sourceId, before)
        : credentials.deleteFoldSourceCredential(sourceId)
    ).catch((error: unknown) =>
      log.warn(`evt=memory_index_record_old_key_kept source=${sourceId} error=${errorName(error)}`),
    );
  }
  return { record, registered };
}

/**
 * Moves a connected memory's own index record onto its account's key as the
 * account's row holds it now: "moved", or "on_key" when the record holds that
 * key already, which asks nothing of the provider. A memory with no record of
 * its own at the account's address is refused, and nothing is made. The
 * caller runs it in the queue a connect of the space waits in.
 */
export async function rekeyIndexRecord(input: {
  accountId: string;
  space: string;
  sourceId: string;
}): Promise<"moved" | "on_key"> {
  const account = requireStoredMemoryAccount(input.accountId);
  const source = getFoldSource(input.sourceId);
  if (!source) {
    throw noOwnRecordRefusal();
  }
  if (sameKey(keyOf(source), account.credentialRef)) {
    return "on_key";
  }
  // The registry's row already names the record, so there is nothing to register.
  await writeIndexRecord(
    { accountId: account.id, space: input.space, title: source.name, ownRecord: source.id, rewriteOnly: true },
    () => undefined,
  );
  return "moved";
}

/** Removes a memory's own index record (`index-record.ts` says which is) and its grant on the key it holds. */
export async function removeIndexRecord(sourceId: string): Promise<void> {
  const source = getFoldSource(sourceId);
  if (!source?.isManual) {
    return;
  }
  removeRow(sourceId);
  const key = keyOf(source);
  const credentials = await import("../../knowledge/fold-source-credentials.js");
  await (key
    ? credentials.revokeFoldSourceCredentialGrant(sourceId, key)
    : credentials.deleteFoldSourceCredential(sourceId));
  clearFoldSourceClientCache(sourceId);
}

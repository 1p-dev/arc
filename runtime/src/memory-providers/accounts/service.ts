/**
 * Memory accounts: the Accounts page's Memory group (section 03). The
 * instance's own chat index and its bundled Fold Community are listed without
 * being added; a tenant's Fold Community server is added with its address and
 * a key, and Fold with a pasted token, each key in the vault. Adding ends with
 * the last step every account has: what it is used for, how it bills, and a
 * switch, where a paying account starts as "only when you pick it" until the
 * operator says yes.
 */

import { randomUUID } from "node:crypto";
import { phraseCanBill } from "../../canon/billing-phrase.js";
import { normaliseFoldEndpoint } from "../../knowledge/fold-sources/service.js";
import { FoldSourcesError, parseFoldSourceCredentialRef } from "../../knowledge/fold-sources/types.js";
import { listedSpaceRef } from "../../memory-space-registry/ref.js";
import { listConnectAgainMemorySpaces, listConnectedMemorySpaces } from "../../memory-space-registry/registry.js";
import { findStoredMemorySpace } from "../../memory-space-registry/store.js";
import { alreadyConnectedElsewhere, placesOf, takenByConnect } from "./connect-places.js";
import { ownIndexRecordOf } from "./index-record.js";
import { accountCredentialPrincipal, listAccountServerSpaces, type AccountSpace } from "./open.js";
import type { MemoryLeftOnOldKey } from "./rekey.js";
import {
  deleteStoredMemoryAccount,
  findStoredMemoryAccount,
  saveStoredMemoryAccount,
  setStoredMemoryAccountPlace,
  type StoredMemoryAccount,
} from "./store.js";
import { connectRefusal, sourcesReachingSpace, type SpaceTwin } from "./twins.js";
import {
  connectedCounts,
  hostOf,
  requireAddableProvider,
  requireStoredMemoryAccount,
  viewOf,
  type MemoryAccountView,
} from "./views.js";

/** A space an account reaches, with what already reaches it here, if anything. */
export type ListedSpace = AccountSpace & {
  /** Its memory space ref, the name every output gives it (`memory-space-registry/ref.ts`). */
  ref?: string;
  /** The sources here that reach it already: a memory connected from this or
   *  another account, or a plain Fold source. Absent when none does. */
  connectedHere?: SpaceReachedHere[];
  /** Where a memory already kept here for the space is used. A connect from the account that names no projects and no
   *  access keeps these, each at its access. Set too for a memory with no source left here, which `connectedHere`
   *  can't show. Absent when the space has none, or when another account holds it. */
  keeps?: { projectIds: string[]; everyProject: boolean };
};

/**
 * What reaches a space here, with what connecting the space from the account
 * would answer: the refusal, which names what is in the way and the one step
 * that removes it, or, for the account's own memory, that connecting it again
 * is allowed and what it does.
 */
export type SpaceReachedHere = SpaceTwin & ({ refusal: string } | { connectAgain: string });

/** The answers `connectMemory` gives, read the way it reads them (`connectChecks` in memories.ts). */
function reachedHere(account: StoredMemoryAccount, spaceId: string): SpaceReachedHere[] {
  const twins = sourcesReachingSpace(account.provider, spaceId);
  if (twins.length === 0) {
    return [];
  }
  const row = findStoredMemorySpace(account.provider, spaceId);
  if (row && !takenByConnect(row, account)) {
    const refusal = alreadyConnectedElsewhere(row).message;
    return twins.map((twin) => ({ ...twin, refusal }));
  }
  const own = ownIndexRecordOf(row);
  const inTheWay = twins.find((twin) => twin.sourceId !== own);
  return twins.map((twin) => {
    if (twin.sourceId !== own) {
      return { ...twin, refusal: connectRefusal(twin).message };
    }
    return inTheWay
      ? { ...twin, refusal: connectRefusal(inTheWay).message }
      : {
          ...twin,
          connectAgain: `Already here as the memory ${twin.name} (${twin.ref}). Connecting it again from this account is allowed: with no projects and no access named it keeps where the memory is used and the access it has there, and naming them replaces those. It reads the space's details again, a repository's owner and name included.`,
        };
  });
}

/** The places a connect of the space from this account keeps when it names none. */
function keptPlaces(account: StoredMemoryAccount, spaceId: string): ListedSpace["keeps"] {
  const row = findStoredMemorySpace(account.provider, spaceId);
  const places = row && takenByConnect(row, account) ? placesOf(row) : undefined;
  return places ? { projectIds: places.projects, everyProject: places.everyProject } : undefined;
}

function withConnectedHere(account: StoredMemoryAccount, spaces: readonly AccountSpace[]): ListedSpace[] {
  return spaces.map((space) => {
    const here = reachedHere(account, space.id);
    const keeps = keptPlaces(account, space.id);
    const ref = listedSpaceRef(account.provider, account.url, space.id);
    return {
      ...space,
      ...(ref ? { ref } : {}),
      ...(here.length > 0 ? { connectedHere: here } : {}),
      ...(keeps ? { keeps } : {}),
    };
  });
}

export type AddMemoryAccountInput = {
  provider: unknown;
  url: unknown;
  credentialRef?: unknown;
  controlUrl?: unknown;
};

/**
 * Adds an account, or brings the one at the same address up to date. Its
 * spaces are listed with the key before anything is saved, which proves the
 * address and the key together; a refusal keeps nothing. A use that can bill
 * starts as only when you pick it, and the last step's answer moves it. The
 * memories connected from it then move onto its key (`rekey.ts`); one the key
 * does not reach stays on the key it had and comes back in `leftOnOldKey`.
 */
export async function addMemoryAccount(input: AddMemoryAccountInput): Promise<{
  account: MemoryAccountView;
  spaces: ListedSpace[];
  /** The memories connected from it that its key did not reach, each with its step; absent when none. */
  leftOnOldKey?: MemoryLeftOnOldKey[];
}> {
  const addable = requireAddableProvider(input.provider);
  const provider = addable.id;
  const facts = addable.added;
  const url = normaliseFoldEndpoint(input.url);
  const controlUrl =
    input.controlUrl === undefined || input.controlUrl === "" ? undefined : normaliseFoldEndpoint(input.controlUrl);
  const credentialRef =
    input.credentialRef === undefined ? undefined : parseFoldSourceCredentialRef(input.credentialRef);
  if (facts.connect === "token" && !credentialRef) {
    throw new FoldSourcesError(
      "memory_account_token_required",
      `${addable.name} needs a token. ${addable.added.keyHint}`,
    );
  }
  const existing = findStoredMemoryAccount(provider, url);
  // A try with a key proves it under an id of its own, never under the account
  // already at this address: a refused key must not touch or name that
  // account (roll 120). A new account keeps the id; an account already here
  // takes the grant over below, once the key is proved. Without a key, the
  // account here is re-proved with its own key, and nothing is granted.
  const id = credentialRef || !existing ? `${provider}:${randomUUID()}` : existing.id;
  const { linkFoldSourceCredential, revokeFoldSourceCredentialGrant } =
    await import("../../knowledge/fold-source-credentials.js");
  let granted = false;
  if (credentialRef) {
    ({ grantCreated: granted } = await linkFoldSourceCredential(accountCredentialPrincipal(id), credentialRef));
  }
  let handedOver = false;
  // Takes back what this try granted: its own grant, and the one it gave the
  // account here if the try then failed. Never a grant that was there before.
  const takeBack = async (options: { tryOnly: boolean }) => {
    if (!credentialRef) {
      return;
    }
    if (granted) {
      await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(id), credentialRef).catch(() => {});
    }
    if (handedOver && existing && !options.tryOnly) {
      await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(existing.id), credentialRef).catch(() => {});
    }
  };
  let spaces: AccountSpace[];
  let saved: StoredMemoryAccount;
  try {
    spaces = await listAccountServerSpaces(id, {
      provider,
      url,
      ...(controlUrl ? { controlUrl } : {}),
      credentialRef: credentialRef ?? existing?.credentialRef,
    });
    if (credentialRef && existing) {
      // The key is proved: the account here can read it before its row names it.
      ({ grantCreated: handedOver } = await linkFoldSourceCredential(
        accountCredentialPrincipal(existing.id),
        credentialRef,
      ));
    }
    const canCost = phraseCanBill(facts.bills);
    saved = await saveStoredMemoryAccount({
      id,
      provider,
      name: addable.added.accountName(hostOf(url)),
      url,
      // Adding an account again without its control address keeps the one it has.
      ...(controlUrl || existing?.controlUrl ? { controlUrl: controlUrl ?? existing?.controlUrl } : {}),
      ...(credentialRef || existing?.credentialRef ? { credentialRef: credentialRef ?? existing?.credentialRef } : {}),
      // Nothing that can bill is used by itself before the last step's yes.
      place: canCost ? "when-picked" : "automatic",
      confirmed: !canCost,
    });
    if (credentialRef && saved.id !== id && saved.id !== existing?.id) {
      // Another add of the same address got there first: the grant goes with the row that was kept.
      await linkFoldSourceCredential(accountCredentialPrincipal(saved.id), credentialRef);
    }
  } catch (error) {
    await takeBack({ tryOnly: false });
    throw error;
  }
  if (saved.id !== id) {
    // The row that was kept holds the key now, so the try's own grant goes.
    await takeBack({ tryOnly: true });
  }
  const previous = existing?.credentialRef;
  if (credentialRef && previous && previous.id !== credentialRef.id) {
    // A new key replaces the old one for the account; each memory keeps its own grant until it moves.
    await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(saved.id), previous).catch(() => {});
  }
  // Every memory connected from it moves onto the key its row holds now, each
  // on its own. One an earlier key change left behind is tried again, so
  // adding the account again with the same key finishes the job.
  const { rekeyAccountMemories } = await import("./rekey.js");
  const leftOnOldKey = saved.credentialRef ? await rekeyAccountMemories(saved.id) : [];
  return {
    account: viewOf(saved, connectedCounts().get(saved.id) ?? 0),
    spaces: withConnectedHere(saved, spaces),
    ...(leftOnOldKey.length > 0 ? { leftOnOldKey } : {}),
  };
}

/** The last step's answer, or the account row's switch. */
export async function setMemoryAccountPlace(
  id: unknown,
  place: unknown,
  options: { confirm?: boolean } = {},
): Promise<MemoryAccountView> {
  const account = requireStoredMemoryAccount(id);
  if (place !== "automatic" && place !== "when-picked") {
    throw new FoldSourcesError("memory_account_place_invalid", 'The place is "automatic" or "when-picked".');
  }
  const saved = await setStoredMemoryAccountPlace(account.id, place, options.confirm === true);
  if (!saved) {
    throw new FoldSourcesError("memory_account_not_found", "That memory account was not found.");
  }
  return viewOf(saved, connectedCounts().get(saved.id) ?? 0);
}

/** The spaces an added account can connect, each with what already reaches it here. */
export async function listMemoryAccountSpaces(id: unknown): Promise<ListedSpace[]> {
  const account = requireStoredMemoryAccount(id);
  return withConnectedHere(account, await listAccountServerSpaces(account.id, account));
}

/** Removes an account: its memories are disconnected first, then its own
 *  grant on the key goes. The key itself stays in the vault, which is where
 *  the operator removes it. */
export async function removeMemoryAccount(id: unknown): Promise<{ removed: string; disconnected: string[] }> {
  const account = requireStoredMemoryAccount(id);
  const { disconnectMemory } = await import("./memories.js");
  const disconnected: string[] = [];
  for (const space of listConnectedMemorySpaces().filter((entry) => entry.account === account.id)) {
    await disconnectMemory(space.id);
    disconnected.push(space.indexSource);
  }
  // A memory of this account kept to be connected again goes with it the same way.
  for (const space of listConnectAgainMemorySpaces().filter((entry) => entry.account === account.id)) {
    disconnected.push((await disconnectMemory(space.id)).disconnected);
  }
  if (account.credentialRef) {
    const { revokeFoldSourceCredentialGrant } = await import("../../knowledge/fold-source-credentials.js");
    await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(account.id), account.credentialRef).catch(
      () => {},
    );
  }
  await deleteStoredMemoryAccount(account.id);
  return { removed: account.id, disconnected };
}

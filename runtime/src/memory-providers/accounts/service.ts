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
import type { MemoryProviderId } from "../types.js";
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
   *  another account, or a plain Fold source. Absent when none does. Each
   *  carries the refusal connecting the space would answer with, which names
   *  it and the one step that removes it, for a page to show as it is. */
  connectedHere?: Array<SpaceTwin & { refusal: string }>;
};

function withConnectedHere(provider: MemoryProviderId, url: string, spaces: readonly AccountSpace[]): ListedSpace[] {
  return spaces.map((space) => {
    const here = sourcesReachingSpace(provider, space.id).map((twin) => ({
      ...twin,
      refusal: connectRefusal(twin).message,
    }));
    const ref = listedSpaceRef(provider, url, space.id);
    return { ...space, ...(ref ? { ref } : {}), ...(here.length > 0 ? { connectedHere: here } : {}) };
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
    spaces: withConnectedHere(provider, url, spaces),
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
  return withConnectedHere(account.provider, account.url, await listAccountServerSpaces(account.id, account));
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

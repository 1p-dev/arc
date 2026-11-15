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
import { listSources } from "../../context-sources/service.js";
import { normaliseFoldEndpoint } from "../../knowledge/fold-sources/service.js";
import { FoldSourcesError, parseFoldSourceCredentialRef } from "../../knowledge/fold-sources/types.js";
import { memoryConnectionOf } from "./connection.js";
import { accountCredentialPrincipal, listAccountServerSpaces, type AccountSpace } from "./open.js";
import {
  deleteStoredMemoryAccount,
  findStoredMemoryAccount,
  saveStoredMemoryAccount,
  setStoredMemoryAccountPlace,
  type AddedMemoryProviderId,
} from "./store.js";
import {
  addedFacts,
  connectedCounts,
  hostOf,
  requireStoredMemoryAccount,
  viewOf,
  type MemoryAccountView,
} from "./views.js";

function cleanAddedProvider(value: unknown): AddedMemoryProviderId {
  if (value === "fold-community" || value === "fold-cloud") {
    return value;
  }
  throw new FoldSourcesError(
    "memory_provider_invalid",
    'The memory provider is "fold-community" (a Fold Community server) or "fold-cloud" (Fold).',
  );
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
 * starts as only when you pick it, and the last step's answer moves it.
 */
export async function addMemoryAccount(
  input: AddMemoryAccountInput,
): Promise<{ account: MemoryAccountView; spaces: AccountSpace[] }> {
  const provider = cleanAddedProvider(input.provider);
  const facts = addedFacts(provider);
  const url = normaliseFoldEndpoint(input.url);
  const controlUrl =
    input.controlUrl === undefined || input.controlUrl === "" ? undefined : normaliseFoldEndpoint(input.controlUrl);
  const credentialRef =
    input.credentialRef === undefined ? undefined : parseFoldSourceCredentialRef(input.credentialRef);
  if (facts.connect === "token" && !credentialRef) {
    throw new FoldSourcesError(
      "memory_account_token_required",
      "Fold needs a token: paste a personal access token with the fold area.",
    );
  }
  const existing = findStoredMemoryAccount(provider, url);
  const id = existing?.id ?? `${provider}:${randomUUID()}`;
  const { linkFoldSourceCredential, revokeFoldSourceCredentialGrant } =
    await import("../../knowledge/fold-source-credentials.js");
  let granted = false;
  if (credentialRef) {
    ({ grantCreated: granted } = await linkFoldSourceCredential(accountCredentialPrincipal(id), credentialRef));
  }
  let spaces: AccountSpace[];
  try {
    spaces = await listAccountServerSpaces(id, {
      provider,
      url,
      credentialRef: credentialRef ?? existing?.credentialRef,
    });
  } catch (error) {
    if (granted && credentialRef) {
      await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(id), credentialRef).catch(() => {});
    }
    throw error;
  }
  const canCost = phraseCanBill(facts.bills);
  const saved = await saveStoredMemoryAccount({
    id,
    provider,
    name: provider === "fold-cloud" ? "Fold" : `Fold Community at ${hostOf(url)}`,
    url,
    ...(controlUrl ? { controlUrl } : {}),
    ...(credentialRef || existing?.credentialRef ? { credentialRef: credentialRef ?? existing?.credentialRef } : {}),
    // Nothing that can bill is used by itself before the last step's yes.
    place: canCost ? "when-picked" : "automatic",
    confirmed: !canCost,
  });
  if (credentialRef && saved.id !== id) {
    // Another add of the same address got there first: the grant goes with the row that was kept.
    await linkFoldSourceCredential(accountCredentialPrincipal(saved.id), credentialRef);
    await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(id), credentialRef).catch(() => {});
  }
  const previous = existing?.credentialRef;
  if (credentialRef && previous && previous.id !== credentialRef.id) {
    // A new key replaces the old one for the account and for every memory connected from it.
    await revokeFoldSourceCredentialGrant(accountCredentialPrincipal(saved.id), previous).catch(() => {});
    const { rekeyAccountMemories } = await import("./memories.js");
    await rekeyAccountMemories(saved.id, credentialRef);
  }
  return { account: viewOf(saved, connectedCounts().get(saved.id) ?? 0), spaces };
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

/** The spaces an added account can connect. */
export async function listMemoryAccountSpaces(id: unknown): Promise<AccountSpace[]> {
  const account = requireStoredMemoryAccount(id);
  return listAccountServerSpaces(account.id, account);
}

/** Removes an account: its memories are disconnected first, then its own
 *  grant on the key goes. The key itself stays in the vault, which is where
 *  the operator removes it. */
export async function removeMemoryAccount(id: unknown): Promise<{ removed: string; disconnected: string[] }> {
  const account = requireStoredMemoryAccount(id);
  const { disconnectMemory } = await import("./memories.js");
  const disconnected: string[] = [];
  for (const source of listSources()) {
    if (memoryConnectionOf(source.config)?.account === account.id) {
      await disconnectMemory(source.id);
      disconnected.push(source.id);
    }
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

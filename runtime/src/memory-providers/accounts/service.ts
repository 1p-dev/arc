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
import { listInstanceFoldEndpoints } from "../../knowledge/fold-instance-endpoints.js";
import { normaliseFoldEndpoint } from "../../knowledge/fold-sources/service.js";
import { FoldSourcesError, parseFoldSourceCredentialRef } from "../../knowledge/fold-sources/types.js";
import { memoryProvider } from "../registry.js";
import type { MemoryAccountConnect, MemoryAccountFacts, MemoryProviderId } from "../types.js";
import { memoryConnectionOf } from "./connection.js";
import { accountCredentialPrincipal, listAccountServerSpaces, type AccountSpace } from "./open.js";
import {
  deleteStoredMemoryAccount,
  findStoredMemoryAccount,
  listStoredMemoryAccounts,
  readStoredMemoryAccount,
  saveStoredMemoryAccount,
  setStoredMemoryAccountPlace,
  type AddedMemoryProviderId,
  type MemoryAccountPlace,
  type StoredMemoryAccount,
} from "./store.js";

/** The instance's own accounts, which have no row. */
export const INSTANCE_CHAT_INDEX_ACCOUNT = "instance:chat-index";
export const INSTANCE_FOLD_ACCOUNT = "instance:fold-community";

/** One memory account as the Accounts page and the tools show it. */
export type MemoryAccountView = MemoryAccountFacts & {
  id: string;
  provider: MemoryProviderId;
  providerName: string;
  name: string;
  /** Listed as the instance's own, never added or removed. */
  own: boolean;
  /** The server's host, for an account at an address. */
  host?: string;
  place: MemoryAccountPlace;
  /** The last step of adding it was closed before it was answered. */
  stepOpen: boolean;
  /** Memories connected from it. */
  connected: number;
  /** Its spaces can be connected to projects from here. */
  connectsSpaces: boolean;
};

/** A provider an account can be added for, as the Add an account dialog offers it. */
export type MemoryProviderChoice = MemoryAccountFacts & {
  id: AddedMemoryProviderId;
  name: string;
  description: string;
  connect: MemoryAccountConnect;
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function connectedCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const source of listSources()) {
    const connection = memoryConnectionOf(source.config);
    if (connection) {
      counts.set(connection.account, (counts.get(connection.account) ?? 0) + 1);
    }
  }
  return counts;
}

function addedFacts(provider: AddedMemoryProviderId) {
  const added = memoryProvider(provider).added;
  if (!added) {
    throw new FoldSourcesError("memory_provider_not_addable", "That memory provider is not added as an account.");
  }
  return added;
}

function viewOf(account: StoredMemoryAccount, connected: number): MemoryAccountView {
  const provider = memoryProvider(account.provider);
  const { connect: _connect, ...facts } = addedFacts(account.provider);
  return {
    ...facts,
    id: account.id,
    provider: account.provider,
    providerName: provider.name,
    name: account.name,
    own: false,
    host: hostOf(account.url),
    place: account.place,
    stepOpen: !account.confirmed,
    connected,
    connectsSpaces: true,
  };
}

/** The instance's own accounts: its chat index always, and its bundled Fold
 *  Community when it has one. */
function ownAccounts(): MemoryAccountView[] {
  const chatIndex = memoryProvider("instance-index");
  const fold = memoryProvider("fold-community");
  const own: MemoryAccountView[] = [
    {
      ...chatIndex.own!,
      id: INSTANCE_CHAT_INDEX_ACCOUNT,
      provider: chatIndex.id,
      providerName: chatIndex.name,
      name: "This instance's chat index",
      own: true,
      place: "automatic",
      stepOpen: false,
      connected: 0,
      connectsSpaces: false,
    },
  ];
  if (listInstanceFoldEndpoints().some((endpoint) => endpoint.label === "local")) {
    own.push({
      ...fold.own!,
      id: INSTANCE_FOLD_ACCOUNT,
      provider: fold.id,
      providerName: fold.name,
      name: "Fold Community on this instance",
      own: true,
      place: "automatic",
      stepOpen: false,
      connected: 0,
      // Its spaces are this instance's Memory Spaces, made and connected on the Memories page.
      connectsSpaces: false,
    });
  }
  return own;
}

export function listMemoryAccounts(): MemoryAccountView[] {
  const counts = connectedCounts();
  return [
    ...ownAccounts(),
    ...listStoredMemoryAccounts().map((account) => viewOf(account, counts.get(account.id) ?? 0)),
  ];
}

export function listMemoryProviderChoices(): MemoryProviderChoice[] {
  return (["fold-community", "fold-cloud"] as const).map((id) => {
    const provider = memoryProvider(id);
    return { ...addedFacts(id), id, name: provider.name, description: provider.description };
  });
}

/** A stored account, or the refusal that names it. */
export function requireStoredMemoryAccount(id: unknown): StoredMemoryAccount {
  const account = typeof id === "string" ? readStoredMemoryAccount(id.trim()) : null;
  if (!account) {
    throw new FoldSourcesError("memory_account_not_found", "That memory account was not found.");
  }
  return account;
}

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

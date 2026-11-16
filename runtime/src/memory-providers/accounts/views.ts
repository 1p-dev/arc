/**
 * The memory accounts as the Accounts page, the Add an account dialog and the
 * runtime methods show them: the instance's own (its chat index, its bundled
 * Fold Community), which have no row, then each added one. Adding, the last
 * step's answer, listing spaces and removing are `service.ts`'s.
 */

import { listSources } from "../../context-sources/service.js";
import { listInstanceFoldEndpoints } from "../../knowledge/fold-instance-endpoints.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { memoryProvider } from "../registry.js";
import {
  savesFromAgents,
  type MemoryAccountConnect,
  type MemoryAccountFacts,
  type MemoryProviderId,
} from "../types.js";
import { memoryConnectionOf } from "./connection.js";
import {
  listStoredMemoryAccounts,
  readStoredMemoryAccount,
  type AddedMemoryProviderId,
  type MemoryAccountPlace,
  type StoredMemoryAccount,
} from "./store.js";

/** The instance's own accounts, which have no row. */
export const INSTANCE_CHAT_INDEX_ACCOUNT = "instance:chat-index";
export const INSTANCE_FOLD_ACCOUNT = "instance:fold-community";

/** One memory account as the Accounts page and the tools show it. */
export type MemoryAccountView = MemoryAccountFacts & {
  /** Agents can save to its memories from Player One now (`savesFromAgents`). */
  savesFromAgents: boolean;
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
  savesFromAgents: boolean;
  id: AddedMemoryProviderId;
  name: string;
  description: string;
  connect: MemoryAccountConnect;
};

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function connectedCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const source of listSources()) {
    const connection = memoryConnectionOf(source.config);
    if (connection) {
      counts.set(connection.account, (counts.get(connection.account) ?? 0) + 1);
    }
  }
  return counts;
}

export function addedFacts(provider: AddedMemoryProviderId) {
  const added = memoryProvider(provider).added;
  if (!added) {
    throw new FoldSourcesError("memory_provider_not_addable", "That memory provider is not added as an account.");
  }
  return added;
}

export function viewOf(account: StoredMemoryAccount, connected: number): MemoryAccountView {
  const provider = memoryProvider(account.provider);
  const { connect: _connect, ...facts } = addedFacts(account.provider);
  return {
    ...facts,
    savesFromAgents: savesFromAgents(provider, facts),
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
      savesFromAgents: savesFromAgents(chatIndex, chatIndex.own!),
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
      savesFromAgents: savesFromAgents(fold, fold.own!),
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
    const facts = addedFacts(id);
    return {
      ...facts,
      savesFromAgents: savesFromAgents(provider, facts),
      id,
      name: provider.name,
      description: provider.description,
    };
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

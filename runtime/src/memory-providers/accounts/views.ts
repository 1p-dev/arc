/**
 * The memory accounts as the Accounts page, the Add an account dialog and the
 * runtime methods show them: the instance's own (its chat index, its bundled
 * Fold Community), which have no row, then each added one. Adding, the last
 * step's answer, listing spaces and removing are `service.ts`'s.
 */

import { listSources } from "../../context-sources/service.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { addableProvider, addableProviders, ownAccountProviders } from "../registry.js";
import {
  savesFromAgents,
  type AddableProvider,
  type MemoryAccountConnect,
  type MemoryAccountFacts,
  type MemoryProviderDeclares,
  type MemoryProviderId,
} from "../types.js";
import { memoryConnectionOf } from "./connection.js";
import {
  listStoredMemoryAccounts,
  readStoredMemoryAccount,
  type MemoryAccountPlace,
  type StoredMemoryAccount,
} from "./store.js";

/** One memory account as the Accounts page and the tools show it. */
export type MemoryAccountView = MemoryAccountFacts & {
  /** Agents can save to its memories from Player One now (`savesFromAgents`). */
  savesFromAgents: boolean;
  id: string;
  provider: MemoryProviderId;
  providerName: string;
  /** What its provider can do at all (section 06), for what a page offers. */
  declares: MemoryProviderDeclares;
  /** The server is one the operator runs: "your server at <host>". */
  selfRun: boolean;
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
  id: MemoryProviderId;
  name: string;
  description: string;
  connect: MemoryAccountConnect;
  selfRun: boolean;
  declares: MemoryProviderDeclares;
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

/** The provider an account of this id is added for, or the refusal that names none. */
export function requireAddableProvider(provider: unknown): AddableProvider {
  const found = addableProvider(provider);
  if (!found) {
    const names = addableProviders()
      .map((entry) => `"${entry.id}" (${entry.name})`)
      .join(" or ");
    throw new FoldSourcesError("memory_provider_invalid", `The memory provider is ${names}.`);
  }
  return found;
}

/** An added account's facts, as its provider declares them. */
function accountFacts(provider: AddableProvider): MemoryAccountFacts {
  const { runs, bills, takesSaves } = provider.added;
  return { runs, bills, takesSaves };
}

export function viewOf(account: StoredMemoryAccount, connected: number): MemoryAccountView {
  const provider = requireAddableProvider(account.provider);
  const facts = accountFacts(provider);
  return {
    ...facts,
    savesFromAgents: savesFromAgents(provider, facts),
    id: account.id,
    provider: provider.id,
    providerName: provider.name,
    declares: provider.declares,
    selfRun: provider.added.selfRun,
    name: account.name,
    own: false,
    host: hostOf(account.url),
    place: account.place,
    stepOpen: !account.confirmed,
    connected,
    connectsSpaces: true,
  };
}

/** The instance's own accounts, which have no row: each provider's that it has now. */
function ownAccounts(): MemoryAccountView[] {
  return ownAccountProviders().flatMap((provider): MemoryAccountView[] => {
    const own = provider.own;
    if (!own?.present()) {
      return [];
    }
    const facts: MemoryAccountFacts = { runs: own.runs, bills: own.bills, takesSaves: own.takesSaves };
    return [
      {
        ...facts,
        savesFromAgents: savesFromAgents(provider, facts),
        id: own.id,
        provider: provider.id,
        providerName: provider.name,
        declares: provider.declares,
        selfRun: false,
        name: own.name,
        own: true,
        place: "automatic",
        stepOpen: false,
        connected: 0,
        // Its spaces are this instance's own (its Memory Spaces, its chats),
        // made on their pages rather than connected from an account.
        connectsSpaces: false,
      },
    ];
  });
}

export function listMemoryAccounts(): MemoryAccountView[] {
  const counts = connectedCounts();
  return [
    ...ownAccounts(),
    ...listStoredMemoryAccounts().flatMap((account) =>
      // A row whose provider is not one an account is added for is left out rather than guessed at.
      addableProvider(account.provider) ? [viewOf(account, counts.get(account.id) ?? 0)] : [],
    ),
  ];
}

export function listMemoryProviderChoices(): MemoryProviderChoice[] {
  return addableProviders().map((provider) => {
    const facts = accountFacts(provider);
    return {
      ...facts,
      savesFromAgents: savesFromAgents(provider, facts),
      id: provider.id,
      name: provider.name,
      description: provider.description,
      connect: provider.added.connect,
      selfRun: provider.added.selfRun,
      declares: provider.declares,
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

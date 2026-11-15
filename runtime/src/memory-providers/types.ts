/**
 * A memory provider: a service that keeps memory and searches it
 * (private-repo/1p/plans/memory-space-providers, sections 01, 02 and 05).
 * One folder and one object each. Search, the read action, the save router,
 * the Accounts page and the Memories page ask the registry (`registry.ts`) and
 * read what a provider declares; none of them tests a provider's name.
 *
 * Search is common to every provider; saving is each provider's own, which
 * `save` points to and `save_memory` names (Frank, 15 November 2026: "common
 * search, own saves").
 */

import type { BillingPhrase } from "../canon/billing-phrase.js";
import type { ContextSource } from "../context-sources/service.js";
import type { SourceBackend, SourceBackendKind } from "../context-sources/source-backend.js";
import type { SaveSystem } from "../memory-save/types.js";

export const MEMORY_PROVIDER_IDS = ["instance-index", "fold-community", "fold-cloud"] as const;
export type MemoryProviderId = (typeof MEMORY_PROVIDER_IDS)[number];

export function isMemoryProviderId(value: unknown): value is MemoryProviderId {
  return typeof value === "string" && (MEMORY_PROVIDER_IDS as readonly string[]).includes(value);
}

/** What a provider keeps and how its hits open: section 01's table, as data. */
export type MemoryProviderDeclares = {
  /** Memory notes, chat history, files. */
  serves: ReadonlyArray<"notes" | "chats" | "files">;
  /** What a hit points to: a file read by lines, a whole item, or a chat at its message. */
  hitOpens: "file-lines" | "whole-item" | "chat-message";
  /** Whether a search can be bounded by when a memory was written. A space
   *  whose provider cannot is listed as not searched for a dated search. */
  dateFilter: boolean;
};

/** Where an account runs, how it bills (one of the canon's five phrases) and
 *  whether agents save to its memories (section 02's "Takes saves"). */
export type MemoryAccountFacts = {
  runs: "instance" | "outside";
  bills: BillingPhrase;
  takesSaves: boolean;
};

/** How an account the operator adds is connected: a server's address and its
 *  key, or a pasted token. */
export type MemoryAccountConnect = "address-and-key" | "token";

/** One space opened for search and reads, or why it cannot be. */
export type SpaceOpening = { backend: SourceBackend } | { unavailable: string };

export type MemoryProvider = {
  id: MemoryProviderId;
  /** As people read it: "Fold Community", "Fold". */
  name: string;
  /** One line on what it is, for its card. */
  description: string;
  declares: MemoryProviderDeclares;
  /** The instance's own account of it, listed without being added. */
  own?: MemoryAccountFacts;
  /** An account of it the operator adds, and how it is connected. */
  added?: MemoryAccountFacts & { connect: MemoryAccountConnect };
  /** The `backend` a Fold source row stores for a space this provider keeps.
   *  Absent for a provider whose spaces are not Fold sources. */
  sourceBackend?: SourceBackendKind;
  /** The service that answers search and reads for one of its spaces. */
  open?(space: ContextSource): Promise<SpaceOpening>;
  /** How agents save to its spaces, as `save_memory`'s answer names it once.
   *  Absent: it takes no saves from agents yet. */
  save?: SaveSystem;
};

/** Whether agents can save to an account's memories from Player One now:
 *  the account takes saves and its provider has a save entry. Fold takes
 *  saves, but Player One has no way to write one there yet, so it reads
 *  false until its provider declares one. */
export function savesFromAgents(provider: MemoryProvider, facts: MemoryAccountFacts): boolean {
  return facts.takesSaves && provider.save !== undefined;
}

/** A provider whose spaces are Fold sources: it opens them. */
export type SpaceProvider = MemoryProvider & {
  sourceBackend: SourceBackendKind;
  open(space: ContextSource): Promise<SpaceOpening>;
};

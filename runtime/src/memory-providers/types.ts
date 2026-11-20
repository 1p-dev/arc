/**
 * A memory provider: a service that keeps memory and searches it
 * (private-repo/1p/plans/memory-space-providers, sections 01, 05 and 06).
 * One folder and one object each. Search, the read action, the save router,
 * the Accounts page and the Memories page ask the registry (`registry.ts`) and
 * read what a provider declares; none of them tests a provider's name, which
 * `provider-names.guard.test.ts` holds them to.
 *
 * Search is common to every provider; saving is each provider's own, which
 * `save` points to and `save_memory` names (Frank, 15 November 2026: "common
 * search, own saves"). What else a technology does (its sleep, its spaces,
 * sharing, copying and billing) is declared the same way (section 06), so a
 * page or a tool offers an action only when the provider has the part for it.
 */

import type { BillingPhrase } from "../canon/billing-phrase.js";
import type { ContextSource } from "../context-sources/service.js";
import type { SourceBackend, SourceBackendKind } from "../context-sources/source-backend.js";
import type { SaveSystem } from "../memory-save/types.js";
import type { MemberTarget, SpaceMember } from "./member-facts.js";
import type { AccountSpace, SpaceLevel } from "./space-facts.js";

export type { AccountSpace, SpaceLevel, SpacePayer } from "./space-facts.js";

export const MEMORY_PROVIDER_IDS = ["instance-index", "fold-community", "fold-cloud"] as const;
export type MemoryProviderId = (typeof MEMORY_PROVIDER_IDS)[number];

export function isMemoryProviderId(value: unknown): value is MemoryProviderId {
  return typeof value === "string" && (MEMORY_PROVIDER_IDS as readonly string[]).includes(value);
}

/** What one counts on a provider's bill, in its own units. */
export type MemoryMeter = "search" | "read" | "save" | "index" | "sleep" | "storage";

/** Who a provider can give one of its spaces to, itself. */
export type MemoryShareGrantee = "person" | "team" | "organisation";

/** What a technology can do at all: section 06's capabilities, as data. */
export type MemoryProviderDeclares = {
  /** Memory notes, chat history, files. */
  serves: ReadonlyArray<"notes" | "chats" | "files">;
  /** What a hit points to: a file read by lines, a whole item, or a chat at its message. */
  hitOpens: "file-lines" | "whole-item" | "chat-message";
  /** Whether a search can be bounded by when a memory was written. A space
   *  whose provider cannot is listed as not searched for a dated search. */
  dateFilter: boolean;
  /** Who keeps a space in order: this instance (Engram), the provider's own
   *  sleep, or nobody. Engram takes only the first (`sleep.ts`). */
  sleep: "instance" | "provider" | "none";
  /** Who the provider itself can give a space to. Empty: it shares nothing. */
  sharesWith: readonly MemoryShareGrantee[];
  /** A space's files can be read out whole. */
  copiesOut: boolean;
  /** Files can be copied into one of its spaces. */
  copiesIn: boolean;
  /** What counts on its bill. Empty: nothing does. */
  meters: readonly MemoryMeter[];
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

/** An account of it the operator adds. */
export type AddedAccountFacts = MemoryAccountFacts & {
  connect: MemoryAccountConnect;
  /** The server is one the operator runs, not a service: "your server at <host>". */
  selfRun: boolean;
  /** What key it takes, one sentence, as the refusal for a missing one says it. */
  keyHint: string;
  /** What the account is called once added, from its server's host. */
  accountName(host: string): string;
};

/** The instance's own account of a provider, listed without being added. */
export type OwnAccount = MemoryAccountFacts & {
  id: string;
  name: string;
  /** The instance has it now. */
  present(): boolean;
};

/** Reads an account's key from the vault for one call, through the account's
 *  own grant; the key is never kept. */
export type AccountKey = <T>(use: (credential: string) => Promise<T>) => Promise<T>;

/** An added account as a provider's parts are handed it. */
export type AccountAccess = { url: string; controlUrl?: string; key: AccountKey };

/** Listing the spaces an account reaches. */
export type SpacesPart = {
  /** What one of its spaces is called, and many: "space", "project". */
  noun: { one: string; many: string };
  /** Its listing says the level held or who pays, so connecting a space reads it. */
  reportsHeld: boolean;
  /** Its listing says which spaces index a git repository (`AccountSpace.repository`), so a connect
   *  must read the space there to know the kind it makes. */
  namesRepositories: boolean;
  /** Every space the account's key reaches, with the level held and who pays.
   *  Also how adding an account proves its address and key together: a
   *  refusal throws, saying what the provider answered. A provider that can
   *  ends its request at `deadlineMs`; the caller's own deadline holds either way. */
  list(account: AccountAccess, options?: { deadlineMs?: number }): Promise<AccountSpace[]>;
  /**
   * The id the provider gives a space a caller names some other way it
   * answers to (a project's slug), asked with the account's key: what a
   * connect compares and keeps, so a slug can never miss a source already on
   * that space. Null when the key reaches no space by that name. Absent: a
   * space is named by its id alone.
   */
  identify?: (account: AccountAccess, ref: string) => Promise<string | null>;
};

/**
 * Reading what a space says about itself, for its description when the
 * provider's listing gives none (Frank, 2026-11-20: the opening of the
 * space's own guide, read through its provider). The text of the first guide
 * file the space has, in the provider's own order, or null when it has none.
 * Never throws for a missing file; a refusal of the key throws.
 */
export type DescribePart = {
  guide(account: AccountAccess, spaceId: string): Promise<string | null>;
};

/** A provider's own member operations, for one space, with the account's key. The
 *  provider checks the holder may share the space, and its refusal says why. */
export type MembersPart = {
  list(account: AccountAccess, space: string): Promise<SpaceMember[]>;
  /** Gives the target this level, or moves it there. */
  set(account: AccountAccess, space: string, target: MemberTarget, level: SpaceLevel): Promise<void>;
  /** Takes every grant the target holds on the space away. */
  remove(account: AccountAccess, space: string, target: MemberTarget): Promise<void>;
};

/** One file of a space, as a copy carries it: its path in the space and its text. */
export type CopyFile = { path: string; text: string };

/** A provider whose spaces' files can be read out whole (`declares.copiesOut`). */
export type CopyOutPart = {
  /** The space's files, each as text, and the paths left out with why. */
  read(space: string): Promise<{ files: CopyFile[]; left: Array<{ path: string; why: string }> }>;
  /** The space's name and purpose, for the space the copy makes, from its files as read and masked. */
  describe(files: readonly CopyFile[], space: string): { title: string; purpose: string };
};

/** A provider whose spaces take copied files (`declares.copiesIn`). */
export type CopyInPart = {
  /** Where each file goes in one of its spaces, the guidance a new space starts with, and what stays behind. */
  plan(files: readonly CopyFile[]): {
    writes: CopyFile[];
    guidance: { overview?: string; saving?: string };
    left: Array<{ path: string; why: string }>;
  };
  /** Makes a space in the account's organisation; its id. */
  make(
    account: AccountAccess,
    space: { title: string; purpose: string; overview?: string; saving?: string },
  ): Promise<string>;
  /** The files already there, by path, with their SHA-256: a copy that stopped picks up from them. */
  present(account: AccountAccess, space: string): Promise<Map<string, string>>;
  /** Writes one file whole, or says in a sentence why the provider would not take it: the operator reads it as it is. */
  write(account: AccountAccess, space: string, file: CopyFile): Promise<{ written: true } | { refused: string }>;
};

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
  own?: OwnAccount;
  /** An account of it the operator adds. */
  added?: AddedAccountFacts;
  /** The `backend` a Fold source row stores for a space this provider keeps.
   *  Absent for a provider whose spaces are not Fold sources. */
  sourceBackend?: SourceBackendKind;
  /** The service that answers search and reads for one of its spaces. */
  open?(space: ContextSource): Promise<SpaceOpening>;
  /** How agents save to its spaces, as `save_memory`'s answer names it once.
   *  Absent: it takes no saves from agents yet. */
  save?: SaveSystem;
  /** Listing an added account's spaces. Absent: an account connects none. */
  spaces?: SpacesPart;
  /** Reading a space's own guide, for its description. Absent: only the listing describes it. */
  describe?: DescribePart;
  /** The provider's own member operations. Absent: it shares nothing itself. */
  members?: MembersPart;
  /** Reading a space's files out whole, for a copy to another provider. */
  copyOut?: CopyOutPart;
  /** Copying files into one of its spaces. */
  copyIn?: CopyInPart;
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

/** A provider an account can be added for. */
export type AddableProvider = MemoryProvider & { added: AddedAccountFacts; spaces: SpacesPart };

/**
 * The space a connect is about (section 06, "A space is connected once"): the
 * id its provider gives it, proven before anything is checked, and one connect
 * of it at a time.
 *
 * A caller may name a space some other way its provider answers to (a Fold
 * Community project's slug). Every check after this one compares the id the
 * provider gave, so a slug can never miss a source already on the space.
 *
 * Two connects of one new space at once would each make an index record and a
 * row, and the second's refusal would take away the first's record. Connects of
 * one space run one after another, in this process. That is enough: the
 * registry and the Fold sources live in this instance's 1p.db, which only this
 * gateway process writes, so no other process can interleave a connect. The
 * queue sits on the process, not the module, since the plugin loader can
 * evaluate this module twice.
 */

import { withTimeout } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { MemoryProviderId } from "../types.js";
import { ACCOUNT_LISTING_DEADLINE_MS, accountAccess } from "./open.js";
import type { StoredMemoryAccount } from "./store.js";
import { requireAddableProvider } from "./views.js";

/** A space as a connect names it: the id its provider gives it, and what the caller typed. */
export type ProvenSpace = { id: string; named: string };

function quoted(value: unknown): string {
  return JSON.stringify(typeof value === "string" ? value.slice(0, 200) : String(value));
}

/** The id the account's provider gives the space the caller named, or a refusal with the step to take. */
export async function provenSpace(account: StoredMemoryAccount, input: unknown): Promise<ProvenSpace> {
  const named = typeof input === "string" ? input.trim() : "";
  if (!named) {
    throw new FoldSourcesError(
      "memory_space_required",
      `Name the space to connect by the id its account lists: memory_accounts action=spaces account=${account.id}.`,
    );
  }
  const provider = requireAddableProvider(account.provider);
  if (!provider.spaces.identify) {
    return { id: named, named };
  }
  const id = await withTimeout(
    async () => (await provider.spaces.identify?.(accountAccess(account.id, account), named)) ?? null,
    { timeoutMs: ACCOUNT_LISTING_DEADLINE_MS, label: `naming ${provider.name}'s ${provider.spaces.noun.one}` },
  ).catch(() => null);
  if (!id) {
    throw new FoldSourcesError(
      "memory_space_not_found",
      `${provider.name} at ${account.url} named no ${provider.spaces.noun.one} ${quoted(named)} that the account ${account.name} reaches, so nothing was connected. Name it by the id memory_accounts action=spaces account=${account.id} lists.`,
      { space: named },
    );
  }
  return { id, named };
}

const connectQueue = resolveGlobalSingleton(
  Symbol.for("player-one.memory-accounts.connect-queue"),
  () => new KeyedAsyncQueue(),
);

/** Runs one connect of this space after any other connect of it has finished. */
export function oneConnectAtATime<T>(provider: MemoryProviderId, spaceId: string, work: () => Promise<T>): Promise<T> {
  return connectQueue.enqueue(`${provider}:${spaceId.trim().toLowerCase()}`, work);
}

/**
 * A space is connected once (section 06, "A space is connected once"). Its
 * identity is its provider and the id the provider gave it, which never
 * changes: never the address as someone typed it, its name or its slug. A
 * second way to reach a space is refused both ways, naming the first and the
 * one step that clears it, and nothing is taken over or merged.
 *
 * This module finds what already reaches a space here: a plain Fold source,
 * a memory connected from an account, or an account whose key reaches it.
 */

import { listSources, sourceFoldProjectId, type ContextSource } from "../../context-sources/service.js";
import { withTimeout } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { memorySpaceRef } from "../../memory-space-registry/ref.js";
import { connectedRowOfSource } from "../../memory-space-registry/registry.js";
import { foldSourceRef } from "../../search/sources/refs.js";
import { addableProvider, providerFor } from "../registry.js";
import type { MemoryProviderId } from "../types.js";
import { listAccountServerSpaces } from "./open.js";
import { listStoredMemoryAccounts, readStoredMemoryAccount } from "./store.js";

/** Another source that reaches a space, as a refusal and a card name it. */
export type SpaceTwin = {
  sourceId: string;
  name: string;
  /** What an agent names it by, and what search shows. */
  ref: string;
  /** Added by hand or by an agent, rather than found on an endpoint this instance runs. */
  manual: boolean;
  /** The memory account it was connected from, when it is a connected memory and that account is here. */
  account?: { id: string; name: string };
  /** The connected memory whose index record it is, by registry id; `waiting` while it waits to be connected again. */
  memory?: { id: string; waiting: boolean };
};

function twinOf(source: ContextSource, registered: readonly ContextSource[]): SpaceTwin {
  // A source that is a connected memory's index record is that memory, from
  // its account, live or waiting to be connected again: never a plain source.
  const row = connectedRowOfSource(source.id);
  const account = row?.account ? readStoredMemoryAccount(row.account) : null;
  return {
    sourceId: source.id,
    name: source.name,
    // A connected memory is named by its memory space ref; a plain source by its tag.
    ref:
      (row ? memorySpaceRef({ ...row, account: row.account ?? undefined }) : null) ?? foldSourceRef(source, registered),
    manual: source.isManual === true,
    ...(account ? { account: { id: account.id, name: account.name } } : {}),
    // Its index record is set (found by it), so it waits only while its account is gone.
    ...(row ? { memory: { id: row.id, waiting: account === null } } : {}),
  };
}

/** A provider's id for a space, as every "connected once" comparison reads it: the providers' ids are lower-case, and a typed one may not be. */
function sameSpaceId(left: string | null | undefined, right: string): boolean {
  return typeof left === "string" && left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** Every source here that reaches the space: by its provider and its own id there, at whatever address. */
export function sourcesReachingSpace(
  provider: MemoryProviderId,
  spaceId: string,
  registered: readonly ContextSource[] = listSources(),
): SpaceTwin[] {
  return registered
    .filter((source) => sameSpaceId(sourceFoldProjectId(source), spaceId) && providerFor(source).id === provider)
    .map((source) => twinOf(source, registered));
}

/** The other sources that reach the same space as this one: what a connected memory's card names. */
export function twinsOf(source: ContextSource, registered: readonly ContextSource[]): SpaceTwin[] {
  const spaceId = sourceFoldProjectId(source);
  if (!spaceId) {
    return [];
  }
  return sourcesReachingSpace(providerFor(source).id, spaceId, registered).filter(
    (twin) => twin.sourceId !== source.id,
  );
}

/** The one step that clears a source in the way, or why there is none to take. */
export function stepThatRemoves(twin: SpaceTwin): string {
  if (twin.memory?.waiting) {
    // A memory waiting to be connected again is named by its registry id.
    const from = twin.account ? ` from the account ${twin.account.name}` : "";
    return `disconnect ${twin.name} (${twin.ref})${from}, kept to be connected again, on the Memories page or with memory_accounts action=disconnect source=${twin.memory.id}`;
  }
  if (twin.account) {
    return `disconnect ${twin.name} (${twin.ref}) from the account ${twin.account.name}, on the Memories page or with memory_accounts action=disconnect source=${twin.sourceId}`;
  }
  if (twin.manual) {
    return `remove the Fold source ${twin.name} (${twin.ref}), from its projects' Fold sources or with fold_sources action=delete id=${twin.sourceId} confirm=${twin.sourceId}`;
  }
  // Found on an endpoint this instance runs: nothing here removes it.
  return `${twin.name} (${twin.ref}) is this instance's own Fold project, which stays; link it to the projects that need it with context_connections`;
}

/** Connecting a space from an account while another source reaches it. */
export function connectRefusal(twin: SpaceTwin): FoldSourcesError {
  const message =
    twin.account || twin.memory || twin.manual
      ? `That space is already reached here by ${twin.name} (${twin.ref}). A space is connected once. To connect it from the account, first ${stepThatRemoves(twin)}.`
      : `That space is already here as this instance's own Fold project ${twin.name} (${twin.ref}), so it is not connected from an account too. Link it to the projects that need it with context_connections.`;
  return new FoldSourcesError("memory_space_already_connected", message, { twin });
}

/**
 * Copying into a space that another source, or another account's memory,
 * already reaches here. A copy ends by connecting the space it filled from
 * the account, which that source would refuse after every file had gone, so
 * the copy is refused before one goes. A space this account already connects
 * is no obstacle: the copy updates where it is used.
 */
export function copyTargetRefusal(
  provider: MemoryProviderId,
  accountId: string,
  target: string,
): FoldSourcesError | null {
  const other = sourcesReachingSpace(provider, target).find((twin) => twin.account?.id !== accountId);
  if (!other) {
    return null;
  }
  const way =
    other.account || other.memory || other.manual
      ? `To copy into it, first ${stepThatRemoves(other)}. Or copy into a new space.`
      : "Copy into a new space instead.";
  return new FoldSourcesError(
    "copy_target_already_connected",
    `That space is already reached here by ${other.name} (${other.ref}). A copy ends by connecting the space it fills, and a space is connected once, so nothing was sent. ${way}`,
    { twin: other },
  );
}

/** How long a plain create waits for one account's listing before passing it over. */
const ACCOUNT_LISTING_DEADLINE_MS = 5_000;

/** What holds a space a plain Fold source would reach: a connected memory, or an account whose key reaches it. */
export type SpaceHolder =
  | { kind: "memory"; twin: SpaceTwin }
  | { kind: "account"; account: { id: string; name: string } };

/**
 * Whether a plain Fold source for this space would be a second way to it: a
 * memory connected from an account reaches it, or an account's key reaches
 * it and it should be connected from there. An account whose listing fails
 * is passed over; the plain source's own probe still checks the space.
 */
export async function findSpaceHolder(input: { backend: string; foldProjectId: string }): Promise<SpaceHolder | null> {
  const provider = providerFor({ config: { backend: input.backend } });
  const memory = sourcesReachingSpace(provider.id, input.foldProjectId).find((twin) => twin.account || twin.memory);
  if (memory) {
    return { kind: "memory", twin: memory };
  }
  if (!addableProvider(provider.id)) {
    return null;
  }
  const accounts = listStoredMemoryAccounts().filter((entry) => entry.provider === provider.id);
  // Asked at once, each with a short deadline, so a server that does not
  // answer costs the create seconds rather than the client's whole backstop.
  const reached = await Promise.all(
    accounts.map((account) =>
      withTimeout(() => listAccountServerSpaces(account.id, account), {
        timeoutMs: ACCOUNT_LISTING_DEADLINE_MS,
        label: "a memory account's spaces",
      }).catch(() => []),
    ),
  );
  const index = reached.findIndex((spaces) => spaces.some((space) => sameSpaceId(space.id, input.foldProjectId)));
  const account = index >= 0 ? accounts[index] : undefined;
  return account ? { kind: "account", account: { id: account.id, name: account.name } } : null;
}

/** Making a plain Fold source for a space something else holds. */
export function plainSourceRefusal(holder: SpaceHolder): FoldSourcesError {
  if (holder.kind === "memory" && holder.twin.memory?.waiting) {
    return new FoldSourcesError(
      "source_is_connected_memory",
      `That space is kept here as the memory ${holder.twin.name} (${holder.twin.ref}), waiting to be connected again from its account. A space is connected once: connect it again on the Memories page, or ${stepThatRemoves(holder.twin)} first.`,
      { twin: holder.twin },
    );
  }
  if (holder.kind === "memory") {
    return new FoldSourcesError(
      "source_is_connected_memory",
      `That space is already connected here as the memory ${holder.twin.name} (${holder.twin.ref}), from the account ${holder.twin.account?.name ?? "it came from"}. A space is connected once: search it as ${holder.twin.ref}, and change the projects it is used in on the Memories page or with memory_accounts action=update source=${holder.twin.sourceId}.`,
      { twin: holder.twin },
    );
  }
  return new FoldSourcesError(
    "source_reached_by_account",
    `The memory account ${holder.account.name} reaches that space. A space is connected once, from its account: connect it with memory_accounts action=connect account=${holder.account.id} and the space's id, or on the Memories page, rather than as a plain Fold source.`,
    { account: holder.account },
  );
}

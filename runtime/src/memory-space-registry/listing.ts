/**
 * Every memory space as the MCP server's `memory_spaces` lists it, and one
 * looked up by its ref (Frank, 2026-11-20): its title, kind, ref, description,
 * what the operator's key may do with it, the level its account holds, and
 * how to save to it. A connected space waiting to be connected again is
 * listed with its step, never as searchable.
 *
 * An entry names a space once, by its `ref` (Frank, 2026-11-20: every output
 * shows the new ref, never an older form beside it): the card's `name`, which
 * is the ref whenever there is one, is left out. With no ref here, the
 * instance's own are named by `slug` and the rest by `id`.
 */

import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { memoryProvider } from "../memory-providers/registry.js";
import { SPACE_LEVEL_LABELS } from "../memory-providers/space-facts.js";
import { memorySpaceCard, type MemorySpaceCard } from "./card.js";
import { connectAgainStep } from "./connect-again.js";
import { displayTitle } from "./describe.js";
import { listConnectAgainMemorySpaces, listMemorySpaces, type MemorySpace } from "./registry.js";
import { connectedSpaceSaveSystem } from "./save-system.js";

export type MemorySpaceEntry = Omit<MemorySpaceCard, "name"> & {
  status: "live" | "connect-again";
  /** What the operator's key may do with it here. */
  access: string;
  /** The level its account holds on it, as people read it; for the instance's own, that it is its own. */
  level: string | null;
  /** How a note is saved to it, in one sentence. */
  save: string;
};

function saveHow(space: MemorySpace, card: MemorySpaceCard): string {
  if (space.kind === "instance") {
    return "An Arc agent saves here: ask one in a chat (chat_start or chat_send), and it files the note in this space's inbox with save_memory.";
  }
  const save = connectedSpaceSaveSystem(space);
  if (save) {
    return `${save.name}: ${save.how}`;
  }
  return `Arc takes no saves for it yet: notes are added at ${card.providerName}${card.host ? ` (${card.host})` : ""} with its own tools and your own key.`;
}

export function memorySpaceEntry(space: MemorySpace): MemorySpaceEntry {
  const card = memorySpaceCard(space);
  const { name: _sameAsRef, ...shown } = card;
  const level =
    space.kind === "instance" ? "this instance's own" : space.held?.level ? SPACE_LEVEL_LABELS[space.held.level] : null;
  return { ...shown, status: "live", access: "search and read", level, save: saveHow(space, card) };
}

/** The spaces kept here that wait to be connected again, as entries that say so. */
function connectAgainEntries(): MemorySpaceEntry[] {
  return listConnectAgainMemorySpaces().map((space) => {
    const provider = memoryProvider(space.provider);
    const host = space.account ? hostOf(readStoredMemoryAccount(space.account)?.url) : undefined;
    const title = displayTitle({
      title: space.title,
      spaceId: space.spaceId,
      providerName: provider.name,
      noun: provider.spaces?.noun.one,
      host,
    });
    const step = connectAgainStep(space);
    return {
      id: space.id,
      kind: "connected",
      provider: space.provider,
      providerName: provider.name,
      title,
      ref: null,
      description: `${title}, kept here with its places but not connected yet.`,
      descriptionFrom: "built",
      ...(host ? { host } : {}),
      status: "connect-again",
      access: `none until it is connected again: ${step}`,
      level: space.held?.level ? SPACE_LEVEL_LABELS[space.held.level] : null,
      save: step,
    };
  });
}

function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
}

/** Every memory space here: the live ones in registry order, then those waiting to be connected again. */
export function listMemorySpaceEntries(spaces: readonly MemorySpace[] = listMemorySpaces()): MemorySpaceEntry[] {
  return [...spaces.map(memorySpaceEntry), ...connectAgainEntries()];
}

/**
 * Renaming a memory space here (Frank, 2026-11-20): the title shown for a
 * space is its provider's own unless a local title overrides it, and this is
 * the one way to set and clear that title, for every kind. The Memories
 * page's rename on a space's card and `memory_accounts` `update` with `title`
 * both reach it through `memory_spaces.set_title`.
 *
 * - One of the instance's own spaces is its own provider: its title is its
 *   README's first heading, rewritten by `setMemorySystemTitle`, the path its
 *   page has always used. Cleared, the heading becomes its slug, the name it
 *   shows with no title.
 * - A space connected from an account, a repository space among them, keeps
 *   its provider's title on its registry row and shows a local one over it
 *   (`title_from = 'local'`), which no listing writes over; cleared, it shows
 *   its provider's again, as its last listing said it.
 *
 * A description is never set here: it stays the provider's (Frank: to change
 * one, edit the Fold project's description, or the repository's
 * `engram/README.md`), and the instance's own keep their SUMMARY.md.
 */

import { listSources, type ContextSource } from "../context-sources/service.js";
import { setMemorySystemTitle } from "../knowledge/memory-systems.js";
import { memorySpaceCard, type MemorySpaceCard } from "./card.js";
import { connectAgainStep } from "./connect-again.js";
import { clipDescription, TITLE_MAX_CHARS } from "./describe.js";
import { MemorySpaceRefusal, quotedInput } from "./refusal.js";
import { listConnectAgainMemorySpaces, listMemorySpaces, resolveMemorySpace, type MemorySpace } from "./registry.js";
import { resolveMemorySpaceRef } from "./resolve-ref.js";
import { memorySpaceSources } from "./space-sources.js";
import { setStoredMemorySpaceLocalTitle } from "./store.js";

export type SpaceTitleDeps = {
  spaces: () => readonly MemorySpace[];
  sources: () => ContextSource[];
  /** The instance's own space: its README's first heading. */
  setInstanceTitle: (slug: string, title: string, actor: string) => unknown;
  /** A connected space's local title; null clears it. */
  setLocalTitle: (id: string, title: string | null) => boolean;
};

const DEFAULT_DEPS: SpaceTitleDeps = {
  spaces: listMemorySpaces,
  sources: listSources,
  setInstanceTitle: setMemorySystemTitle,
  setLocalTitle: setStoredMemorySpaceLocalTitle,
};

const LIST_STEP =
  "list them with memory_accounts action=list (connected memories) or memory_system_list (this instance's own), and name one by its id, its ref or, for one of the instance's own, its slug.";

export type SpaceTitleSet = {
  space: MemorySpace;
  card: MemorySpaceCard;
  /** The title went back to the provider's (for the instance's own, to the slug). */
  cleared: boolean;
};

/** The title a call gives: the text to show, or null to go back to the provider's. */
function titleOf(value: unknown): string | null {
  if (value === null || (typeof value === "string" && !clipDescription(value, TITLE_MAX_CHARS))) {
    return null;
  }
  if (typeof value === "string") {
    return clipDescription(value, TITLE_MAX_CHARS);
  }
  throw new MemorySpaceRefusal(
    "invalid_argument",
    `A memory space's title was given as ${quotedInput(value)}, so nothing was renamed. Send title as text, or as "" or null to go back to its provider's title.`,
  );
}

/** The space a call names: its registry id, an instance space's slug, a connected memory's source id, or its ref. */
function namedSpace(name: string, deps: SpaceTitleDeps): MemorySpace | null {
  const spaces = deps.spaces();
  const direct = resolveMemorySpace(name, spaces);
  if (direct) {
    return direct;
  }
  const sources = deps.sources();
  const resolved = resolveMemorySpaceRef(name, {
    spaces,
    sources,
    spaceSources: memorySpaceSources(spaces, sources),
    listStep: LIST_STEP,
  });
  return resolved.ok && resolved.target.kind === "space" && !resolved.file ? resolved.target.space : null;
}

function notFound(input: unknown): MemorySpaceRefusal {
  const named = typeof input === "string" ? input.trim() : "";
  const waiting = named ? listConnectAgainMemorySpaces().find((space) => space.id === named) : undefined;
  if (waiting) {
    return new MemorySpaceRefusal(
      "memory_connect_again",
      `The memory ${waiting.title} is kept here but not connected yet, so it was not renamed. ${connectAgainStep(waiting)}`,
      { memoryId: waiting.id },
    );
  }
  return new MemorySpaceRefusal(
    "memory_space_not_found",
    `No memory space here is named ${quotedInput(input)}, so nothing was renamed. ${LIST_STEP.charAt(0).toUpperCase()}${LIST_STEP.slice(1)}`,
  );
}

/**
 * Sets the title shown for a memory space here, or clears it with null or an
 * empty title. Safe to repeat. Throws a `MemorySpaceRefusal` with its step
 * when the space or the title cannot be read.
 */
export function setMemorySpaceTitle(
  input: { space: unknown; title: unknown; actor: string },
  deps: SpaceTitleDeps = DEFAULT_DEPS,
): SpaceTitleSet {
  const title = titleOf(input.title);
  const name = typeof input.space === "string" ? input.space.trim() : "";
  const space = name ? namedSpace(name, deps) : null;
  if (!space) {
    throw notFound(input.space);
  }
  if (space.kind === "instance") {
    deps.setInstanceTitle(space.slug, title ?? space.slug, input.actor);
  } else if (!deps.setLocalTitle(space.id, title)) {
    throw notFound(input.space);
  }
  const after = deps.spaces().find((entry) => entry.id === space.id) ?? space;
  return { space: after, card: memorySpaceCard(after), cleared: title === null };
}

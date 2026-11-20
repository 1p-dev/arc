/**
 * The step that makes a memory space searchable here, worded once for every
 * answer that names it (Frank, 2026-11-20: a stable code, what was tried, the
 * next step): a search that names a space with no index refuses with it, a
 * search that names none lists the spaces it could not ask with it, and
 * `save_memory`'s guide says it for a space that is not searchable yet.
 */

/** One of the instance's own spaces with no search index: attaching one, by its slug where one space is meant. */
export function attachSearchIndexStep(slug?: string): string {
  return `attach one on its Memories page (Connect search), or with memory_system_attach_fold${slug ? ` slug=${JSON.stringify(slug)}` : ""}`;
}

/** A connected space with no index record here: connecting it again from its account. */
export const CONNECT_AGAIN_FOR_SEARCH_STEP = "connect it again from its account on the Memories page";

/** A step as a sentence of its own. */
export function stepSentence(step: string): string {
  return `${step.charAt(0).toUpperCase()}${step.slice(1)}.`;
}

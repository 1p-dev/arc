/**
 * The step that makes a memory space searchable here, worded once for every
 * answer that names it (Frank, 2026-11-20: a stable code, what was tried, the
 * next step): a search that names a space with no index refuses with it, a
 * search that names none lists the spaces it could not ask with it, and
 * `save_memory`'s guide says it for a space that is not searchable yet.
 */

import { isFoldConfigured } from "../knowledge/fold-endpoint-url.js";

/**
 * One of the instance's own spaces with no search index: attaching one, by its
 * slug where one space is meant. On an instance with no Fold of its own,
 * `memory_system_attach_fold` refuses (`fold_not_configured`), so the step is
 * the Memories page alone, and says why (Frank, 2026-11-20).
 */
export function attachSearchIndexStep(slug?: string, foldHere: boolean = isFoldConfigured()): string {
  const page = "attach one on its Memories page (Connect search)";
  if (!foldHere) {
    return `${page}; memory_system_attach_fold cannot, since this instance has no Fold of its own (fold_not_configured)`;
  }
  return `${page}, or with memory_system_attach_fold${slug ? ` slug=${JSON.stringify(slug)}` : ""}`;
}

/** A connected space with no index record here: connecting it again from its account. */
export const CONNECT_AGAIN_FOR_SEARCH_STEP = "connect it again from its account on the Memories page";

/** A step as a sentence of its own. */
export function stepSentence(step: string): string {
  return `${step.charAt(0).toUpperCase()}${step.slice(1)}.`;
}

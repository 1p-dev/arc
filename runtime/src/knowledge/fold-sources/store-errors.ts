/**
 * What a refusal from the Fold sources store (`context-sources/store.ts`, which
 * throws bare codes) means, in words a person can act on. The runtime methods
 * that write Fold sources (`fold_sources.*`, `memory_accounts.*`) answer with
 * these, so a page never shows a code; the code stays beside the sentence for
 * an agent or a log.
 */

import { FoldSourcesError } from "./types.js";

const STORE_REFUSALS: Readonly<Record<string, string>> = {
  fold_source_project_id_invalid:
    "That is not a Fold project or space id this instance can keep: a Fold Community project is kept by its id, and a fold space by its space id.",
  fold_source_project_id_required: "Name the Fold project or space to connect.",
  fold_source_endpoint_url_invalid: "That is not a Fold address Player One can use. Check the address.",
  fold_source_endpoint_url_required: "Enter the Fold address.",
  fold_source_identity_conflict: "That Fold project or space is already connected here as another Fold Source.",
  fold_source_id_conflict: "A Fold Source with that id already exists.",
  fold_source_name_required: "Give the Fold Source a name.",
  fold_source_not_found: "That Fold Source was not found.",
  fold_source_not_manual:
    "That Fold Source was found by this instance's own Fold, not added by hand, so it is changed there.",
  fold_source_in_use: "That Fold Source is still in use.",
};

/** A Fold Sources refusal, as it is; a store code, as its sentence; any other bare code, as a plain failure. */
export function foldSourcesRefusal(error: unknown, fallback: string): FoldSourcesError {
  if (error instanceof FoldSourcesError) {
    return error;
  }
  const code = error instanceof Error ? error.message : "";
  const sentence = STORE_REFUSALS[code];
  if (sentence) {
    return new FoldSourcesError(code, sentence);
  }
  // A sentence some other layer wrote is kept; a bare code is never shown.
  if (code && !/^[a-z0-9_]+$/.test(code)) {
    return new FoldSourcesError(fallback, code);
  }
  return new FoldSourcesError(
    fallback,
    "Player One could not save that Fold connection. Try again, and tell the operator if it keeps failing.",
    code ? { cause: code } : undefined,
  );
}

/**
 * What connecting a Fold Space adds to a Fold Source: its kind, its checks,
 * and what each refusal from Fold Spaces tells the person or agent doing it.
 *
 * A Fold Space is stored as a manual Fold Source whose backend is
 * `fold-spaces`. Its query address is the source's endpoint and its space id
 * is the source's Fold project id, so the identity, the project links and the
 * vault credential work as they do for any other Fold Source.
 */

import { FoldSpacesError } from "../fold-spaces/client.js";
import { isFoldSpaceId } from "../fold-spaces/wire.js";
import { foldAnswerDetails, foldAnswerWords, foldUnavailableRefusal, isFoldUnavailable } from "./fold-unavailable.js";
import { FoldSourcesError } from "./types.js";

export const FOLD_SOURCE_BACKENDS = ["fold", "fold-spaces"] as const;
export type FoldSourceBackend = (typeof FOLD_SOURCE_BACKENDS)[number];

export function cleanFoldSourceBackend(value: unknown): FoldSourceBackend {
  if (value === undefined || value === null || value === "" || value === "fold") {
    return "fold";
  }
  if (value === "fold-spaces") {
    return "fold-spaces";
  }
  throw new FoldSourcesError("backend_invalid", 'The backend is "fold" (Fold Opensource) or "fold-spaces".');
}

export function cleanFoldSpaceId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!isFoldSpaceId(raw)) {
    throw new FoldSourcesError(
      "fold_space_id_invalid",
      "Enter the fold space's id: 3 to 63 lower-case letters, digits and hyphens, as Fold shows it.",
    );
  }
  return raw;
}

/** Fold Spaces gives every connection its own token: there is no instance
 *  credential to fall back on, as there is for this instance's own Fold. */
export function requireFoldSpaceCredential<T>(credentialRef: T | undefined): T {
  if (!credentialRef) {
    throw new FoldSourcesError(
      "fold_space_token_required",
      "A Fold Space needs a token. Capture a personal access token with the fold area, from the platform the space belongs to.",
    );
  }
  return credentialRef;
}

/** What a failed check of a Fold Space means, in words a person can act on.
 *  Fold's own code goes with it, so an agent can explain what happened. */
export function foldSpaceProbeError(error: unknown): FoldSourcesError {
  if (error instanceof FoldSourcesError) {
    return error;
  }
  if (!(error instanceof FoldSpacesError)) {
    return new FoldSourcesError(
      "fold_space_unavailable",
      "Arc could not reach Fold at that address. Check the query address.",
    );
  }
  const details = { ...foldAnswerDetails(error), ...(error.detail ? { foldDetail: error.detail } : {}) };
  switch (error.code) {
    case "unauthorised":
      return new FoldSourcesError(
        "fold_space_token_refused",
        "Fold refused the token. Use a personal access token with the fold area, made on the platform the space belongs to.",
        details,
      );
    case "not-found":
      return new FoldSourcesError(
        "fold_space_not_found",
        "Fold has no space with that id that this token can see. Check the id, or ask the space's admin to share it with you.",
        details,
      );
    case "not-permitted":
      return new FoldSourcesError(
        "fold_space_not_permitted",
        "Fold does not let this token read that space. Ask the space's admin for access.",
        details,
      );
    case "rate-limited":
    case "busy":
      return new FoldSourcesError("fold_space_busy", "Fold is busy. Try again in a minute.", details);
    default:
      if (isFoldUnavailable(error)) {
        return foldUnavailableRefusal(error, "the fold space could not be checked", { details });
      }
      return new FoldSourcesError(
        "fold_space_unavailable",
        `Arc could not open that fold space. ${foldAnswerWords(error)}.`,
        details,
      );
  }
}

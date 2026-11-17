/**
 * When a Fold Spaces failure means Fold is unavailable just now, rather than
 * a wrong token or a wrong address: a 5xx of Fold's own (`identity-unavailable`,
 * `access-unavailable`, `store-unavailable` and the rest), or a 5xx, 429 or
 * 408 that something in front of Fold answered for it, such as CloudFront's
 * 502 or 504 for a function that ran out of time. Worth trying again in a
 * minute. A Fold Space's source and a Fold account both say it in these words,
 * and both keep Fold's code and the status for the log.
 */

import { FoldSpacesError } from "../fold-spaces/client.js";
import { FoldSourcesError } from "./types.js";

export const FOLD_UNAVAILABLE_CODE = "fold_unavailable";

/** Fold's refusal detail is the server's text: kept short. */
const DETAIL_MOST = 200;

export function isFoldUnavailable(error: FoldSpacesError): boolean {
  return error.status >= 500 || (!error.foldAnswered && (error.status === 429 || error.status === 408));
}

/** Fold's code, the status and its detail, for the log. */
export function foldAnswerDetails(error: FoldSpacesError): Record<string, unknown> {
  const detail = error.foldAnswered ? error.detail.trim().slice(0, DETAIL_MOST) : "";
  return { foldCode: error.code, foldStatus: error.status, ...(detail ? { foldDetail: detail } : {}) };
}

/** What answered, for the end of a sentence: Fold's code and status with its detail, or the status alone. */
export function foldAnswerWords(error: FoldSpacesError): string {
  if (!error.foldAnswered) {
    return `HTTP ${error.status}, with no answer from Fold itself`;
  }
  const detail = error.detail.trim().slice(0, DETAIL_MOST);
  return `Fold answered ${error.code}, HTTP ${error.status}${detail ? `: ${detail}` : ""}`;
}

/** Fold unavailable just now; `blocked` says what could not be done ("the fold space could not be checked"). */
export function foldUnavailableRefusal(
  error: FoldSpacesError,
  blocked: string,
  extra: { after?: string; details?: Record<string, unknown> } = {},
): FoldSourcesError {
  return new FoldSourcesError(
    FOLD_UNAVAILABLE_CODE,
    `Fold is unavailable just now, so ${blocked}. Try again in a minute. (${foldAnswerWords(error)}${
      extra.after ? `, after ${extra.after}` : ""
    }.)`,
    { ...foldAnswerDetails(error), ...extra.details },
  );
}

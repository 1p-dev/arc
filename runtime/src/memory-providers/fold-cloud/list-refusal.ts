/**
 * What a failed listing of a token's spaces tells the person adding or testing
 * a Fold account, each case with its own code and with Fold's code, the status
 * and the time taken in the details for the log:
 *
 * - the token refused (`fold_space_token_refused`), or not allowed to list
 *   (`fold_space_not_permitted`): a new token is needed;
 * - Fold busy (`fold_space_busy`) or unavailable just now (`fold_unavailable`:
 *   a 5xx of Fold's own such as `identity-unavailable`, or a 5xx, 429 or 408
 *   something in front of Fold answered, or no answer in time): try again;
 * - an answer that is not Fold's query part (`fold_query_address_wrong`: the
 *   web app's page, the control address's refusal, a 404);
 * - Fold not reached at all (`fold_space_unavailable`), with the network's cause.
 *
 * Only the listing's own failures come here; the Vault's pass through as
 * they are. On mai (17 Nov 2026) four adds failed after 13.5 s each on Fold's
 * `identity-unavailable`, and the sentence they got named none of this.
 */

import { collectErrorGraphCandidates, extractErrorCode } from "../../infra/errors.js";
import { GateTimeoutError } from "../../infra/request-gate.js";
import { TimeoutError } from "../../infra/timeout.js";
import {
  FOLD_UNAVAILABLE_CODE,
  foldAnswerDetails,
  foldAnswerWords,
  foldUnavailableRefusal,
  isFoldUnavailable,
} from "../../knowledge/fold-sources/fold-unavailable.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";
import { FoldSpacesShapeError } from "../../knowledge/fold-spaces/wire.js";

const NOT_LISTED = "the spaces this token reaches were not listed";

/** Statuses Fold's own refusal gives a call that is not one of its query part's. */
const NOT_THIS_ROUTE: ReadonlySet<number> = new Set([400, 404, 405]);

/** Words for the network failures an address typed by hand meets most. */
const UNREACHED: Readonly<Record<string, string>> = {
  ENOTFOUND: "that name does not resolve",
  EAI_AGAIN: "that name could not be resolved just now",
  ECONNREFUSED: "nothing answers there",
  ECONNRESET: "the connection was cut",
  EHOSTUNREACH: "that host cannot be reached",
  ENETUNREACH: "that network cannot be reached",
  ETIMEDOUT: "the connection timed out",
  UND_ERR_CONNECT_TIMEOUT: "the connection timed out",
  CERT_HAS_EXPIRED: "its certificate has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "its certificate is for another name",
  DEPTH_ZERO_SELF_SIGNED_CERT: "its certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "its certificate is self-signed",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "its certificate could not be verified",
};

function seconds(ms: number): string {
  return ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

function networkCode(error: unknown): string | undefined {
  for (const candidate of collectErrorGraphCandidates(error, (current) => [current.cause])) {
    const code = extractErrorCode(candidate);
    if (code && /^[A-Z][A-Z0-9_]+$/.test(code)) {
      return code;
    }
  }
  return undefined;
}

function wrongAddress(address: string, answered: string, details: Record<string, unknown>): FoldSourcesError {
  return new FoldSourcesError(
    "fold_query_address_wrong",
    `${address} answered, but not as Fold's query address, so no spaces were listed (${answered}). Check the address: it is the one Fold's searches and reads go to, not Fold's web app or its control address.`,
    details,
  );
}

function fromFoldSpaces(error: FoldSpacesError, address: string, elapsedMs: number): FoldSourcesError {
  const details = { ...foldAnswerDetails(error), elapsedMs };
  const after = seconds(elapsedMs);
  // A refused token, whether Fold said it or no token could be read to send.
  if (error.code === "unauthorised") {
    return new FoldSourcesError(
      "fold_space_token_refused",
      "Fold refused the token. Paste a personal access token with the fold area, made on the platform the spaces belong to.",
      details,
    );
  }
  if (error.foldAnswered && error.code === "not-permitted") {
    return new FoldSourcesError(
      "fold_space_not_permitted",
      `Fold does not let this token list spaces (${foldAnswerWords(error)}). Make a personal access token with the fold area.`,
      details,
    );
  }
  if (error.foldAnswered && (error.code === "busy" || error.code === "rate-limited")) {
    return new FoldSourcesError(
      "fold_space_busy",
      `Fold is busy, so ${NOT_LISTED}. Try again in a minute. (${foldAnswerWords(error)}, after ${after}.)`,
      details,
    );
  }
  if (isFoldUnavailable(error)) {
    return foldUnavailableRefusal(error, NOT_LISTED, { after, details: { elapsedMs } });
  }
  if (!error.foldAnswered || NOT_THIS_ROUTE.has(error.status)) {
    return wrongAddress(address, foldAnswerWords(error), details);
  }
  return new FoldSourcesError(
    "fold_spaces_not_listed",
    `Fold did not list the spaces this token reaches (${foldAnswerWords(error)}, after ${after}).`,
    details,
  );
}

/** The refusal for a listing that failed, `elapsedMs` after it was asked. */
export function foldListRefusal(error: unknown, address: string, elapsedMs: number): FoldSourcesError {
  if (error instanceof FoldSourcesError) {
    return error;
  }
  if (error instanceof FoldSpacesError) {
    return fromFoldSpaces(error, address, elapsedMs);
  }
  if (error instanceof FoldSpacesShapeError) {
    return wrongAddress(address, "its answer was not a list of spaces", { elapsedMs });
  }
  if (TimeoutError.is(error) || error instanceof GateTimeoutError) {
    return new FoldSourcesError(
      FOLD_UNAVAILABLE_CODE,
      `Fold is unavailable just now, so ${NOT_LISTED}. Try again in a minute. (No answer from ${address} after ${seconds(elapsedMs)}.)`,
      { elapsedMs },
    );
  }
  const code = networkCode(error);
  const why = code ? (UNREACHED[code] ?? `the connection failed (${code})`) : "the call failed before Fold answered";
  return new FoldSourcesError(
    "fold_space_unavailable",
    `Arc could not reach Fold at ${address}: ${why}. Check the query address.`,
    { ...(code ? { cause: code } : {}), elapsedMs },
  );
}

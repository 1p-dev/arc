/**
 * What a failed listing of a token's spaces tells the person adding or testing
 * a Fold account: Fold's own answer when it gave one, the status alone when
 * something in front of Fold answered for it, and why Fold could not be reached
 * otherwise. Each case has its own code, and Fold's code, the status and how
 * long the call took ride in the details for the log (mai, 17 Nov 2026: four
 * adds failed after 13.5 s each with one sentence that named none of them).
 */

import { collectErrorGraphCandidates, extractErrorCode } from "../../infra/errors.js";
import { TimeoutError } from "../../infra/timeout.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";
import { FoldSpacesShapeError } from "../../knowledge/fold-spaces/wire.js";

/** Fold's refusal detail is the server's text: kept short in a sentence. */
const DETAIL_MOST = 200;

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
  return `${Math.max(1, Math.round(ms / 1000))} s`;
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

function foldAnswer(error: FoldSpacesError, elapsedMs: number): FoldSourcesError {
  const details = { foldCode: error.code, foldStatus: error.status, elapsedMs };
  const detail = error.detail.trim().slice(0, DETAIL_MOST);
  const answered = `${detail ? `${detail} ` : ""}(Fold's code ${error.code}, HTTP ${error.status}, after ${seconds(elapsedMs)})`;
  if (error.code === "unauthorised") {
    return new FoldSourcesError(
      "fold_space_token_refused",
      "Fold refused the token. Paste a personal access token with the fold area, made on the platform the spaces belong to.",
      details,
    );
  }
  const later = error.status >= 500 || error.status === 429;
  return new FoldSourcesError(
    error.code === "busy" || error.code === "rate-limited" ? "fold_space_busy" : "fold_spaces_not_listed",
    `Fold did not list the spaces this token reaches. It answered: ${answered}.${
      later ? " That is on Fold's side: try again in a minute." : ""
    }`,
    details,
  );
}

/** The refusal for a listing that failed, `elapsedMs` after it was asked. */
export function foldListRefusal(error: unknown, address: string, elapsedMs: number): FoldSourcesError {
  if (error instanceof FoldSourcesError) {
    return error;
  }
  if (error instanceof FoldSpacesError && error.foldAnswered) {
    return foldAnswer(error, elapsedMs);
  }
  if (error instanceof FoldSpacesError && error.status >= 500) {
    return new FoldSourcesError(
      "fold_spaces_no_answer",
      `Fold's query address, ${address}, answered HTTP ${error.status} after ${seconds(elapsedMs)} with no answer from Fold itself, so the token's spaces were not listed. Fold's query part failed or ran out of time on its side: try again in a minute.`,
      { foldStatus: error.status, elapsedMs },
    );
  }
  if (error instanceof FoldSpacesError || error instanceof FoldSpacesShapeError) {
    return new FoldSourcesError(
      "fold_query_address_wrong",
      `${address} answered${error instanceof FoldSpacesError ? ` HTTP ${error.status}` : ""}, but not as Fold's query address, so no spaces were listed. Check the address: it is the one Fold's searches and reads go to, not Fold's web app or its control address.`,
      { ...(error instanceof FoldSpacesError ? { foldStatus: error.status } : {}), elapsedMs },
    );
  }
  if (TimeoutError.is(error)) {
    return new FoldSourcesError(
      "fold_spaces_no_answer",
      `Fold did not answer at ${address} within ${seconds(error.timeoutMs)}, so the token's spaces were not listed. Try again in a minute.`,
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

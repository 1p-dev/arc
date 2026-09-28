/**
 * The record every interactive sign-in leaves: one gateway log line and one
 * durable diagnostic event when it starts, and the same again when it ends.
 *
 * Both halves exist because an investigation reads them at different times.
 * The gateway log is the first thing anyone reads, but it lives in the pod and
 * goes with it on the next roll; the diagnostic trail (`oauth-debug.log` under
 * the state dir) survives restarts and rolls. On 2026-09-28 the question "did
 * the operator's sign-in of this account ever reach the tenant?" could not be
 * answered from either: the pod had been replaced since, and the trail only
 * recorded token-exchange failures, never a start, a success, or the failures
 * that happen before the exchange.
 *
 * Neither half carries a secret, the operator's pasted input, an email, or
 * provider prose: profile ids, the provider id, a closed outcome or failure
 * code, and the new credential's expiry.
 */

import type { Logger } from "./account-identity.js";
import type { OAuthConnectResult } from "./oauth-connect-common.js";
import { writeOAuthDiagnosticEvent } from "./oauth-debug-log.js";

function field(label: string, value: string | undefined): string {
  return value ? ` ${label}=${value}` : "";
}

/** Record that an operator began a sign-in, and from which row. */
export function recordOAuthConnectStart(params: { log?: Logger; provider: string; originProfileId?: string }): void {
  params.log?.info(
    `[oauth-connect] sign-in started provider=${params.provider}${field("origin", params.originProfileId)}`,
  );
  writeOAuthDiagnosticEvent("oauth_connect_attempt", {
    source: "oauth_connect",
    provider: params.provider,
    ...(params.originProfileId ? { originProfileId: params.originProfileId } : {}),
  });
}

/**
 * Record how a sign-in ended, and hand the result back so the caller can
 * return it in the same expression. Exactly one line and one event per call.
 */
export function recordOAuthConnectResult(params: {
  log?: Logger;
  provider?: string;
  originProfileId?: string;
  result: OAuthConnectResult;
}): OAuthConnectResult {
  const { result } = params;
  const provider = params.provider ?? "unknown";
  if (result.ok) {
    params.log?.info(
      `[oauth-connect] sign-in completed provider=${provider} outcome=${result.outcome} ` +
        `profile=${result.profileId} row=${result.created ? "new" : "existing"}` +
        field("origin", params.originProfileId) +
        ` expires=${new Date(result.expiresAt).toISOString()}`,
    );
    writeOAuthDiagnosticEvent("oauth_connect_success", {
      source: "oauth_connect",
      provider,
      profileId: result.profileId,
      ...(params.originProfileId ? { originProfileId: params.originProfileId } : {}),
      status: result.outcome,
      expiresAt: result.expiresAt,
    });
    return result;
  }
  params.log?.warn(
    `[oauth-connect] sign-in failed provider=${provider} code=${result.code}` +
      field("origin", params.originProfileId) +
      field("wrote", result.wroteProfileId),
  );
  writeOAuthDiagnosticEvent("oauth_connect_FAILED", {
    source: "oauth_connect",
    provider,
    // The row a failed sign-in still wrote (a reconnect that signed in as
    // another connected account), else the row it was meant for.
    ...(result.wroteProfileId ? { profileId: result.wroteProfileId } : {}),
    ...(params.originProfileId ? { originProfileId: params.originProfileId } : {}),
    code: result.code,
  });
  return result;
}

import { randomBytes } from "node:crypto";
import { normalizeProviderId } from "../../agents/provider-id.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

/**
 * Single-use, in-process approval token issued exclusively by
 * `executeConnectRouterAsOperator` (operator-extension hosted router setup)
 * so its loopback `providers.connect` call carries operator authority without
 * exposing any bypass to external or agent callers.
 */

type PendingOperatorRouterConnect = {
  provider: string;
  label: string;
  baseUrl?: string;
  expiresAtMs: number;
};

const TOKEN_TTL_MS = 30_000;
const TOKENS = resolveGlobalMap<string, PendingOperatorRouterConnect>(
  Symbol.for("player-one.operator-router-connect-tokens"),
);

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().replace(/\/+$/u, "").toLowerCase();
  return trimmed || undefined;
}

function pruneExpired(now: number): void {
  for (const [token, entry] of TOKENS) {
    if (entry.expiresAtMs <= now) {
      TOKENS.delete(token);
    }
  }
}

export function issueOperatorRouterConnectToken(
  params: { provider: string; label: string; baseUrl?: string },
  now: number = Date.now(),
): string {
  pruneExpired(now);
  const approvalId = randomBytes(24).toString("hex");
  TOKENS.set(approvalId, {
    provider: normalizeProviderId(params.provider),
    label: params.label.trim().toLowerCase(),
    baseUrl: normalizeBaseUrl(params.baseUrl),
    expiresAtMs: now + TOKEN_TTL_MS,
  });
  return approvalId;
}

export function consumeOperatorRouterConnectToken(
  token: string,
  params: { provider: string; label: string; baseUrl?: string },
  now: number = Date.now(),
): boolean {
  pruneExpired(now);
  const entry = TOKENS.get(token);
  if (!entry) {
    return false;
  }
  TOKENS.delete(token);
  if (entry.expiresAtMs <= now) {
    return false;
  }
  return (
    entry.provider === normalizeProviderId(params.provider) &&
    entry.label === params.label.trim().toLowerCase() &&
    entry.baseUrl === normalizeBaseUrl(params.baseUrl)
  );
}

export function clearOperatorRouterConnectTokensForTest(): void {
  TOKENS.clear();
}

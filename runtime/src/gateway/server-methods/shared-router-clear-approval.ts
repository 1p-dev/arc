import { randomBytes } from "node:crypto";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

/**
 * Server-backed one-shot approval tokens for clearing cooldowns on remote/shared
 * routers (`cooldowns.clear` -> `adapter.clearCooldown`).
 *
 * Minted ONLY after a real operator says yes on an approval card (never from an
 * agent-supplied boolean), scoped to the exact approved `profileId` set, short-lived,
 * and deleted on the first redemption attempt whether or not it matches.
 */

export const SHARED_ROUTER_CLEAR_APPROVAL_TTL_MS = 2 * 60 * 1000;
const MAX_LIVE_APPROVALS = 256;
export const SHARED_ROUTER_CLEAR_APPROVAL_PREFIX = "srca-";

type StoredApproval = {
  profileIds: ReadonlySet<string>;
  expiresAtMs: number;
};

const STORE_KEY = Symbol.for("player-one.shared-router-clear-approvals");

function approvalStore(): Map<string, StoredApproval> {
  return resolveGlobalMap<string, StoredApproval>(STORE_KEY);
}

function prune(now: number): void {
  const store = approvalStore();
  for (const [token, entry] of store) {
    if (!Number.isFinite(entry.expiresAtMs) || entry.expiresAtMs <= now) {
      store.delete(token);
    }
  }
  while (store.size >= MAX_LIVE_APPROVALS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    store.delete(oldest);
  }
}

export type SharedRouterClearApproval = {
  token: string;
  expiresAtMs: number;
};

export function issueSharedRouterClearApproval(params: {
  profileIds: readonly string[];
  now?: number;
}): SharedRouterClearApproval {
  const now = params.now ?? Date.now();
  prune(now);
  const normalized = new Set(params.profileIds.map((id) => id.trim()).filter(Boolean));
  const minted = `${SHARED_ROUTER_CLEAR_APPROVAL_PREFIX}${randomBytes(18).toString("base64url")}`;
  const expiresAtMs = now + SHARED_ROUTER_CLEAR_APPROVAL_TTL_MS;
  approvalStore().set(minted, { profileIds: normalized, expiresAtMs });
  return { token: minted, expiresAtMs };
}

/**
 * Redeem a one-shot shared-router clear approval token. Always deletes the token
 * on first presentation so a replayed or probed token can never be reused.
 * Returns the exact Set of approved `profileId`s when valid, or null otherwise.
 */
export function consumeSharedRouterClearApproval(token: string, now: number = Date.now()): ReadonlySet<string> | null {
  const trimmed = token.trim();
  if (!trimmed) {
    return null;
  }
  const store = approvalStore();
  const stored = store.get(trimmed);
  store.delete(trimmed);
  if (!stored) {
    return null;
  }
  if (!Number.isFinite(now) || !Number.isFinite(stored.expiresAtMs) || now >= stored.expiresAtMs) {
    return null;
  }
  return stored.profileIds;
}

/** Test-only: clear all pending approval tokens. */
export function clearSharedRouterClearApprovalsForTest(): void {
  approvalStore().clear();
}

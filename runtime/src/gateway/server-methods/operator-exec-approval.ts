import { resolveGlobalMap } from "../../shared/global-singleton.js";

/**
 * Short-lived, single-use in-process grant issued exclusively by `handleApproveCommand`
 * after verifying the direct operator on a messaging channel or internal chat, so its
 * loopback `exec.approval.resolve` call can satisfy `operatorOnly` cards without altering
 * wire parameters or opening `exec.approval.resolve` to arbitrary loopback callers.
 */

type DirectOperatorApprovalGrant = {
  expiresAtMs: number;
};

const GRANT_TTL_MS = 10_000;
const GRANTS = resolveGlobalMap<string, DirectOperatorApprovalGrant>(
  Symbol.for("player-one.direct-operator-exec-approval-grants"),
);

function grantKey(params: { id: string; decision: string; displayName: string }): string {
  return `${params.id}\u0000${params.decision}\u0000${params.displayName}`;
}

function pruneExpired(now: number): void {
  for (const [key, entry] of GRANTS) {
    if (entry.expiresAtMs <= now) {
      GRANTS.delete(key);
    }
  }
}

export function grantDirectOperatorApproval(
  params: { id: string; decision: string; displayName: string },
  now: number = Date.now(),
): () => void {
  pruneExpired(now);
  const key = grantKey(params);
  GRANTS.set(key, { expiresAtMs: now + GRANT_TTL_MS });
  return () => {
    GRANTS.delete(key);
  };
}

export function consumeDirectOperatorApproval(
  params: { id: string; decision: string; displayName: string },
  now: number = Date.now(),
): boolean {
  pruneExpired(now);
  const key = grantKey(params);
  const entry = GRANTS.get(key);
  if (!entry) {
    return false;
  }
  GRANTS.delete(key);
  return entry.expiresAtMs > now;
}

export function clearDirectOperatorApprovalGrantsForTest(): void {
  GRANTS.clear();
}

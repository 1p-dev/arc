/**
 * Synchronizes Vault access and capability request endings with their operator
 * Inbox entries (`vault-access:<id>` and `vault-capability:<id>`).
 *
 * Keeps direct imports one-way: this module sits in `channels/operator/` and
 * reads Vault request status only through a registered lookup supplied by the
 * gateway, so `vault/` never imports `channels/operator/` and tests that mock
 * `channels/operator/registry.ts` need no extra exports.
 */

import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { VaultRequestEndedStatus } from "../../vault/request-lifecycle.js";
import type { VaultAccessRequestStatus } from "../../vault/types.js";
import { cancelOperatorRequestByDedupeKey, VAULT_DECISION_CANCEL_REASONS } from "./registry.js";

export type VaultInboxRequestKind = "access" | "capability";
export type VaultInboxCloseStatus = VaultRequestEndedStatus | "missing";

export type VaultRequestStatusLookup = (ref: {
  kind: VaultInboxRequestKind;
  id: string;
}) => VaultAccessRequestStatus | "missing" | undefined;

const VAULT_REQUEST_LOOKUP_KEY = Symbol.for("player-one.operator-channel.vault-request-lookup");

const lookupSlot = resolveGlobalSingleton<{ current?: VaultRequestStatusLookup }>(VAULT_REQUEST_LOOKUP_KEY, () => ({}));

/** Register the read-only Vault status lookup used to reconcile pending Vault Inbox entries. */
export function registerVaultRequestStatusLookup(lookup: VaultRequestStatusLookup): () => void {
  lookupSlot.current = lookup;
  return () => {
    if (lookupSlot.current === lookup) {
      lookupSlot.current = undefined;
    }
  };
}

/**
 * Why the Inbox entry of a Vault request closes, taken from the status the Vault
 * holds after the request settled, expired, was cancelled, or disappeared.
 */
export function vaultEntryCloseReason(kind: VaultInboxRequestKind, status: VaultInboxCloseStatus | undefined): string {
  switch (status) {
    case "approved":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessApprove
        : VAULT_DECISION_CANCEL_REASONS.capabilityApprove;
    case "denied":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessDeny
        : VAULT_DECISION_CANCEL_REASONS.capabilityDeny;
    case "expired":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessExpired
        : VAULT_DECISION_CANCEL_REASONS.capabilityExpired;
    case "cancelled":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessCancelled
        : VAULT_DECISION_CANCEL_REASONS.capabilityCancelled;
    case "deleted":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessItemDeleted
        : VAULT_DECISION_CANCEL_REASONS.capabilityGone;
    case "missing":
      return kind === "access"
        ? VAULT_DECISION_CANCEL_REASONS.accessGone
        : VAULT_DECISION_CANCEL_REASONS.capabilityGone;
    default:
      return "superseded";
  }
}

/** Close the pending Inbox entry for a Vault request without sending a withdrawal turn to the asking chat. */
export async function closeVaultInboxEntry(params: {
  kind: VaultInboxRequestKind;
  requestId: string;
  status: VaultInboxCloseStatus | undefined;
}): Promise<{ ok: boolean; error?: string }> {
  const dedupeKey = `${params.kind === "access" ? "vault-access" : "vault-capability"}:${params.requestId}`;
  return await cancelOperatorRequestByDedupeKey({
    dedupeKey,
    reason: vaultEntryCloseReason(params.kind, params.status),
    notifyReplyTarget: false,
  });
}

const VAULT_REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;

function parseVaultDedupeKey(dedupeKey: string | null | undefined):
  | {
      kind: VaultInboxRequestKind;
      id: string;
    }
  | undefined {
  if (typeof dedupeKey !== "string") {
    return undefined;
  }
  if (dedupeKey.startsWith("vault-access:")) {
    const id = dedupeKey.slice("vault-access:".length).trim();
    return id && VAULT_REQUEST_ID_RE.test(id) ? { kind: "access", id } : undefined;
  }
  if (dedupeKey.startsWith("vault-capability:")) {
    const id = dedupeKey.slice("vault-capability:".length).trim();
    return id && VAULT_REQUEST_ID_RE.test(id) ? { kind: "capability", id } : undefined;
  }
  return undefined;
}

/**
 * Reconcile pending Vault Inbox entries against the live Vault store.
 *
 * Closes entries whose underlying Vault request has already settled, expired,
 * been cancelled, or no longer exists in the Vault store. Fails safe: if no
 * lookup is registered, the store is not open (`undefined`), or reading fails,
 * pending entries are left untouched.
 */
export async function reconcileVaultInboxRequests(lookup?: VaultRequestStatusLookup): Promise<{ closed: number }> {
  const resolveStatus = lookup ?? lookupSlot.current;
  if (!resolveStatus) {
    return { closed: 0 };
  }
  const db = getOrchestrationDb();
  const rows = db
    .prepare(
      `SELECT id, dedupeKey FROM operator_requests
       WHERE status = 'pending'
         AND (dedupeKey LIKE 'vault-access:%' OR dedupeKey LIKE 'vault-capability:%')`,
    )
    .all() as Array<{ id: string; dedupeKey: string | null }>;
  if (rows.length === 0) {
    return { closed: 0 };
  }
  let closed = 0;
  for (const row of rows) {
    const parsed = parseVaultDedupeKey(row.dedupeKey);
    if (!parsed) {
      continue;
    }
    let status: VaultAccessRequestStatus | "missing" | undefined;
    try {
      status = resolveStatus(parsed);
    } catch {
      continue;
    }
    if (!status || status === "pending") {
      continue;
    }
    const result = await closeVaultInboxEntry({
      kind: parsed.kind,
      requestId: parsed.id,
      status,
    });
    if (result.ok) {
      closed += 1;
    }
  }
  return { closed };
}

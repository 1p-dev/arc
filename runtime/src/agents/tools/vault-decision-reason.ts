import { VAULT_DECISION_CANCEL_REASONS } from "../../channels/operator/registry.js";
import type { VaultAccessRequestStatus } from "../../vault/types.js";

/**
 * Why the Inbox entry of a Vault request closes, taken from the status the Vault holds after the operator pressed
 * Approve or Deny. The button alone does not say: a request that had already expired grants nothing.
 */
export function vaultEntryCloseReason(
  kind: "access" | "capability",
  status: VaultAccessRequestStatus | undefined,
): string {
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
    default:
      return "superseded";
  }
}

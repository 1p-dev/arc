import { foldEndpointCredentialId } from "../knowledge/fold-endpoint-credentials.js";
import type { VaultItemMetadata, VaultItemStatus } from "../vault/types.js";

const OWN_FOLD_SOURCE_TYPE = "fold-source";
const OWN_FOLD_TOKEN_VAR = "FOLD_TOKEN";

/**
 * The credential id (`endpoint:<hash>:process-env:FOLD_TOKEN`) the gateway
 * creates for this install's own Fold address and `FOLD_TOKEN` environment
 * variable, or null when either cannot be determined.
 */
export function ownInstallFoldCredentialId(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.FOLD_URL?.trim().replace(/\/+$/u, "") ?? "";
  if (!url || !env.FOLD_TOKEN?.trim()) {
    return null;
  }
  return foldEndpointCredentialId({
    url,
    source: "process-env",
    sourceName: OWN_FOLD_TOKEN_VAR,
  });
}

/**
 * True only for the Vault item the gateway created from this install's own
 * Fold address and `FOLD_TOKEN` environment variable. Matched strictly by
 * provenance against what this install would generate now, never by title or
 * prefix; returns false when this install's own credential id is null or when
 * the item carries any unrelated provenance source.
 */
export function isOwnInstallFoldVaultItem(
  metadata: Pick<VaultItemMetadata, "kind" | "provenance">,
  ownFoldCredentialId: string | null,
): boolean {
  if (!ownFoldCredentialId || metadata.kind !== "api-key") {
    return false;
  }
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  const expectedSourceId = `${OWN_FOLD_SOURCE_TYPE}:${ownFoldCredentialId}`;
  if (
    provenance.sourceType !== OWN_FOLD_SOURCE_TYPE ||
    provenance.sourceId !== expectedSourceId ||
    provenance.sourceName !== ownFoldCredentialId ||
    provenance.provider !== "fold"
  ) {
    return false;
  }
  if (
    provenance.sources?.some(
      (source) => source.sourceType !== OWN_FOLD_SOURCE_TYPE || source.sourceId !== expectedSourceId,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Returns the single Vault item matching this install's own Fold env key ONLY
 * when there is exactly one such item and its status is `"active"`. When the
 * item is disabled/deleted, its status is unknown, or more than one item
 * carries that provenance, returns null so none is exempt.
 */
export function singleActiveOwnInstallFoldVaultItem<
  T extends { metadata: Pick<VaultItemMetadata, "kind" | "provenance">; status?: VaultItemStatus },
>(items: readonly T[], ownFoldCredentialId: string | null): T | null {
  if (!ownFoldCredentialId) {
    return null;
  }
  const matches = items.filter((item) => isOwnInstallFoldVaultItem(item.metadata, ownFoldCredentialId));
  return matches.length === 1 && matches[0].status === "active" ? matches[0] : null;
}

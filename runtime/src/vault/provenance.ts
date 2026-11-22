import { LEGACY_CONFIG_VAULT_SOURCE_TYPE } from "../canon/legacy-names.js";
import type {
  VaultItemExposure,
  VaultItemMetadata,
  VaultItemProvenance,
  VaultItemProvenanceSource,
} from "./types.js";

function normalizedSource(source: VaultItemProvenanceSource): VaultItemProvenanceSource | undefined {
  const sourceType = source.sourceType.trim();
  const sourceId = source.sourceId.trim();
  const sourceName = source.sourceName?.trim() || undefined;
  if (!sourceType || !sourceId) {
    return undefined;
  }
  return { sourceType, sourceId, sourceName };
}

export function listVaultProvenanceSources(provenance: VaultItemProvenance | undefined): VaultItemProvenanceSource[] {
  if (!provenance) {
    return [];
  }
  const candidates: VaultItemProvenanceSource[] = [];
  if (provenance.sourceId?.trim() && provenance.sourceType.trim()) {
    candidates.push({
      sourceType: provenance.sourceType,
      sourceId: provenance.sourceId,
      sourceName: provenance.sourceName,
    });
  }
  candidates.push(...(provenance.sources ?? []));
  const unique = new Map<string, VaultItemProvenanceSource>();
  for (const candidate of candidates) {
    const source = normalizedSource(candidate);
    if (source && !unique.has(source.sourceId)) {
      unique.set(source.sourceId, source);
    }
  }
  return [...unique.values()];
}

/** The provenance source type a browser capture for a user_prompt secret field writes. */
export const USER_PROMPT_CAPTURE_SOURCE_TYPE = "user-prompt";

/**
 * Was this item's material typed into a user_prompt secret field?
 *
 * The user chose that field precisely so the agent never sees the value, so
 * such an item is write-only for the model whatever kind the prompt named; the
 * service refuses every model read on it and never issues a read grant for it.
 * The marker is the provenance the capture wrote, and the service keeps it on
 * the item for life (`#requireMetadataTransition`), so a later metadata edit
 * cannot turn a captured note into a readable one.
 */
export function isUserPromptCapturedVaultItem(metadata: VaultItemMetadata): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  return (
    provenance.sourceType.trim() === USER_PROMPT_CAPTURE_SOURCE_TYPE ||
    listVaultProvenanceSources(provenance).some((source) => source.sourceType === USER_PROMPT_CAPTURE_SOURCE_TYPE)
  );
}

export function hasVaultProvenanceSource(metadata: VaultItemMetadata, sourceId: string, sourceType?: string): boolean {
  const normalizedId = sourceId.trim();
  const normalizedType = sourceType?.trim();
  if (!normalizedId) {
    return false;
  }
  return listVaultProvenanceSources(metadata.provenance).some(
    (source) =>
      source.sourceId === normalizedId && (normalizedType === undefined || source.sourceType === normalizedType),
  );
}

export function mergeVaultProvenanceSources(
  ...groups: Array<readonly VaultItemProvenanceSource[]>
): VaultItemProvenanceSource[] {
  const unique = new Map<string, VaultItemProvenanceSource>();
  for (const source of groups.flat()) {
    const normalized = normalizedSource(source);
    if (normalized && !unique.has(normalized.sourceId)) {
      unique.set(normalized.sourceId, normalized);
    }
  }
  return [...unique.values()];
}

export function removeVaultProvenanceSource(metadata: VaultItemMetadata, sourceId: string): VaultItemMetadata {
  const provenance = metadata.provenance;
  if (!provenance) {
    return metadata;
  }
  const sources = listVaultProvenanceSources(provenance).filter((source) => source.sourceId !== sourceId);
  const primary = sources[0];
  if (!primary) {
    return { ...metadata, provenance: undefined };
  }
  return {
    ...metadata,
    provenance: {
      ...provenance,
      sourceType: primary.sourceType,
      sourceId: primary.sourceId,
      sourceName: primary.sourceName,
      sources,
    },
  };
}

/**
 * An item's exposure when its metadata names none: an environment or config import is `legacy-exposed` (a model may
 * have read it), anything else `secure-only`. The store writes it so (`store.ts`).
 */
export function vaultItemExposureOf(metadata: VaultItemMetadata): VaultItemExposure {
  if (metadata.exposure) {
    return metadata.exposure;
  }
  const sourceType = metadata.provenance?.sourceType;
  return sourceType === "process-env" ||
    sourceType === "config-env" ||
    sourceType === "player-one-config" ||
    sourceType === LEGACY_CONFIG_VAULT_SOURCE_TYPE ||
    sourceType?.startsWith("legacy-")
    ? "legacy-exposed"
    : "secure-only";
}

/** Where an item came from when that makes it a provider's own: its card on Accounts, or a link to it there. */
export const PROVIDER_OWN_SOURCE_TYPES: ReadonlySet<string> = new Set(["provider-ui-capture", "provider-connect"]);

/**
 * Why a metadata change is the operator's alone, or undefined when an agent may make it. What an item says about where
 * it came from decides whether it links to a provider's account where only attributed items link (GitHub Copilot's
 * `attributedKeysOnly`, `provider-credential-destination.ts`), so an agent never writes it (re-review of lane O, B):
 *
 * - `provider`: naming a provider where the item named none, or a different one;
 * - `source`: saying the item was typed on a provider's card or linked to it on Accounts;
 * - `exposure`: changing whether a model may have read it (the default an import gets included).
 *
 * Dropping a provider, which only narrows, stays open. Linking an item on Accounts writes all three, as the operator,
 * after the destination check (`provider-credentials.ts`).
 */
export function operatorOnlyMetadataChange(
  before: VaultItemMetadata,
  after: VaultItemMetadata,
): "provider" | "source" | "exposure" | undefined {
  const named = before.provenance?.provider?.trim() || undefined;
  const next = after.provenance?.provider?.trim() || undefined;
  if (next && next !== named) {
    return "provider";
  }
  const sourceBefore = before.provenance?.sourceType;
  const sourceAfter = after.provenance?.sourceType;
  if (sourceAfter !== sourceBefore && PROVIDER_OWN_SOURCE_TYPES.has(sourceAfter ?? "")) {
    return "source";
  }
  if (vaultItemExposureOf(after) !== vaultItemExposureOf(before)) {
    return "exposure";
  }
  return undefined;
}

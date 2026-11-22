import type { VaultItemMetadata, VaultItemProvenance, VaultItemProvenanceSource } from "./types.js";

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
 * The provider a metadata change would newly name for an item: one where it named none, or a different one. Undefined
 * when the provider stays or is dropped, which only narrows.
 *
 * The provider an item names is what links it to that provider's account where only attributed items link (GitHub
 * Copilot's `attributedKeysOnly`, `provider-credential-destination.ts`), so naming one is the operator's alone: an
 * agent that could relabel a git token as a Copilot key could link it (re-review of lane O, B). Linking an item on
 * Accounts names its provider after the destination check (`provider-credentials.ts`).
 */
export function newlyNamedProvider(before: VaultItemMetadata, after: VaultItemMetadata): string | undefined {
  const named = before.provenance?.provider?.trim() || undefined;
  const next = after.provenance?.provider?.trim() || undefined;
  return next && next !== named ? next : undefined;
}

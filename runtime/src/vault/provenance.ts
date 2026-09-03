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

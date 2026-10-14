// The readable summary schema 7 adds to the master manifest (`ManifestSummaryV7`):
// what the drop zone, the move listing, the fresh check and the capacity check
// read without walking `entities`. The export writes it from what it packed;
// `backup.export.estimate` writes it from what it expects to pack, and lane 3
// keeps that one on the export record until the manifest exists.

import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { readSiteSettings } from "../platform/site-settings.js";
import { VERSION } from "../version.js";
import { INSTANCE_ENTITY_TYPE, type EntityTypeV7, type ManifestSummaryV7 } from "./full-contracts.js";

/** The site's own name, or null when it cannot be read. */
export async function readInstanceLabel(): Promise<string | null> {
  try {
    const settings = await readSiteSettings(resolvePlayerOneStateDir());
    return settings.siteName?.trim() || null;
  } catch {
    return null;
  }
}

/** Entities per type. */
export function countEntities(entities: ReadonlyArray<{ type: EntityTypeV7 }>): Partial<Record<EntityTypeV7, number>> {
  const counts: Partial<Record<EntityTypeV7, number>> = {};
  for (const entity of entities) {
    counts[entity.type] = (counts[entity.type] ?? 0) + 1;
  }
  return counts;
}

export async function buildManifestSummary(params: {
  /** Packed entities, or give `counts` directly (the estimate). */
  entities?: ReadonlyArray<{ type: EntityTypeV7 }>;
  counts?: Partial<Record<EntityTypeV7, number>>;
  restoredBytes: number;
  includesSecrets: boolean;
  encrypted: boolean;
}): Promise<ManifestSummaryV7> {
  const counts = params.counts ?? countEntities(params.entities ?? []);
  return {
    sourceRuntimeVersion: VERSION,
    sourceInstanceLabel: await readInstanceLabel(),
    counts,
    restoredBytes: Math.max(0, Math.round(params.restoredBytes)),
    hasInstanceEntity: (counts[INSTANCE_ENTITY_TYPE] ?? 0) > 0,
    includesSecrets: params.includesSecrets, // secret-scan-ok: a flag or field name, not a credential
    encrypted: params.encrypted,
  };
}

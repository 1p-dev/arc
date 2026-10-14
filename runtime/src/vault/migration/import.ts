import { listVaultProvenanceSources, mergeVaultProvenanceSources, removeVaultProvenanceSource } from "../provenance.js";
import type { VaultService } from "../service.js";
import type {
  VaultAction,
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemMetadata,
  VaultPrincipalType,
  VaultStoredItem,
} from "../types.js";
import { discoverProviderCredentialCandidates, type ProviderCredentialDiscoveryInput } from "./provider-credentials.js";
import { migrationCandidateReport } from "./provider-env.js";
import type {
  VaultMigrationCandidate,
  VaultMigrationImportRecord,
  VaultMigrationImportResult,
  VaultMigrationScanResult,
} from "./types.js";

export type MigrationRuntime = ProviderCredentialDiscoveryInput & {
  service: VaultService;
  context: VaultAuthorizationContext;
  now?: () => number;
};

type MigrationGrantSpec = {
  principalType: VaultPrincipalType;
  principalId?: string;
  actions: VaultAction[];
};

const ENVIRONMENT_SOURCE_TYPES = new Set(["process-env", "config-env"]);

/** Every source id `candidate` may be filed under: its own first, then an older build's. */
export function candidateSourceIds(candidate: VaultMigrationCandidate): string[] {
  return [candidate.sourceId, ...(candidate.legacySourceIds ?? [])];
}

/**
 * The item an earlier run imported `candidate` as, and the source id it was
 * found under: the candidate's own, or one an older build stamped.
 */
export async function findImportedCandidateItem(
  service: VaultService,
  context: VaultAuthorizationContext,
  candidate: VaultMigrationCandidate,
): Promise<{ item: VaultStoredItem; sourceId: string } | undefined> {
  for (const sourceId of candidateSourceIds(candidate)) {
    const item = await service.findImportedItem(context, sourceId);
    if (item) {
      return { item, sourceId };
    }
  }
  return undefined;
}

function candidateSource(candidate: VaultMigrationCandidate) {
  return {
    sourceType: candidate.sourceType,
    sourceId: candidate.sourceId,
    sourceName: candidate.sourceName,
  };
}

function isSameEnvironmentKey(
  item: VaultStoredItem,
  candidate: VaultMigrationCandidate,
  projectId: string | undefined,
): boolean {
  if (!ENVIRONMENT_SOURCE_TYPES.has(candidate.sourceType)) {
    return false;
  }
  if (
    item.projectId !== projectId ||
    item.accessMode !== "owner-managed" ||
    item.metadata.kind !== candidate.kind ||
    item.metadata.exposure !== "legacy-exposed"
  ) {
    return false;
  }
  return listVaultProvenanceSources(item.metadata.provenance).some(
    (source) => ENVIRONMENT_SOURCE_TYPES.has(source.sourceType) && source.sourceName === candidate.sourceName,
  );
}

function desiredMetadata(candidate: VaultMigrationCandidate, now: number, duplicateOf?: string): VaultItemMetadata {
  return {
    kind: candidate.kind,
    exposure: "legacy-exposed",
    title: candidate.title,
    description: `Imported from ${candidate.sourceType} ${candidate.sourceName} for ${candidate.providers.join(", ")}.`,
    tags: [...new Set(["migration", "provider", ...candidate.providers])],
    aliases: [...new Set([candidate.sourceName, ...candidate.providers, ...candidate.consumers])],
    provenance: {
      sourceType: candidate.sourceType,
      sourceId: candidate.sourceId,
      sourceName: candidate.sourceName,
      sources: [candidateSource(candidate)],
      provider: candidate.providers[0],
      consumers: [...candidate.consumers],
      precedence: candidate.precedence,
      importedAt: now,
      conflictGroupId: candidate.conflictGroupId,
      duplicateOf,
    },
  };
}

function mergeLegacyMetadata(existing: VaultStoredItem, desired: VaultItemMetadata): VaultItemMetadata {
  const existingProvenance = existing.metadata.provenance;
  const desiredProvenance = desired.provenance;
  const provenance = desiredProvenance
    ? {
        ...desiredProvenance,
        ...existingProvenance,
        sourceType: existingProvenance?.sourceType ?? desiredProvenance.sourceType,
        sourceId: existingProvenance?.sourceId ?? desiredProvenance.sourceId,
        sourceName: existingProvenance?.sourceName ?? desiredProvenance.sourceName,
        consumers: [...new Set([...(existingProvenance?.consumers ?? []), ...(desiredProvenance.consumers ?? [])])],
        importedAt: existingProvenance?.importedAt ?? desiredProvenance.importedAt,
        sources: mergeVaultProvenanceSources(
          listVaultProvenanceSources(existingProvenance),
          listVaultProvenanceSources(desiredProvenance),
        ),
      }
    : existingProvenance;
  return {
    ...existing.metadata,
    exposure: "legacy-exposed",
    tags: [...new Set([...existing.metadata.tags, ...desired.tags])],
    aliases: [...new Set([...existing.metadata.aliases, ...desired.aliases])],
    provenance,
  };
}

function grantCovers(grant: VaultGrant, desired: MigrationGrantSpec): boolean {
  return (
    grant.effect === "allow" &&
    grant.principalType === desired.principalType &&
    grant.principalId === desired.principalId &&
    grant.projectId === undefined &&
    desired.actions.every((action) => grant.actions.includes(action)) &&
    (grant.expiresAt === undefined || grant.expiresAt > Date.now())
  );
}

async function ensureGlobalMigrationGrants(params: {
  service: VaultService;
  context: VaultAuthorizationContext;
  item: VaultStoredItem;
  desired: MigrationGrantSpec[];
}): Promise<number> {
  const existing = await params.service.listItemGrants(params.context, params.item.id);
  let added = 0;
  for (const grant of params.desired) {
    if (existing.some((entry) => grantCovers(entry, grant))) {
      continue;
    }
    const created = await params.service.grantItem(params.context, {
      itemId: params.item.id,
      ...grant,
      // `undefined` defaults to the item's home project. Legacy credentials
      // were visible across the trusted runtime, so migration must request the
      // operator-only explicit global scope.
      projectId: null,
    });
    existing.push(created);
    added += 1;
  }
  return added;
}

async function ensureMigrationGrants(params: {
  service: VaultService;
  context: VaultAuthorizationContext;
  item: VaultStoredItem;
  candidate: VaultMigrationCandidate;
}): Promise<void> {
  const desired: MigrationGrantSpec[] = [
    {
      principalType: "trusted-agents" as const,
      actions: [
        "discover",
        // Legacy process/config credentials were already available across the
        // trusted agent runtime. Preserve that exposure while the old path
        // remains in place; managed infrastructure and OAuth items are
        // tightened separately by their owning integrations.
        ...(!params.candidate.oauthCredential ? (["use"] as const) : []),
      ] as VaultAction[],
    },
    ...params.candidate.consumers.map((consumer) => ({
      principalType: "integration" as const,
      principalId: consumer,
      actions: ["use" as const],
    })),
  ];
  await ensureGlobalMigrationGrants({ ...params, desired });
}

/**
 * Repairs items imported by older builds whose intended global grants were
 * accidentally stored against the migration project. Operator-managed items
 * are deliberately excluded so infrastructure credentials and later operator
 * restrictions are not broadened.
 */
export async function scanProviderEnvironmentMigration(runtime: MigrationRuntime): Promise<VaultMigrationScanResult> {
  const discovered = discoverProviderCredentialCandidates(runtime);
  for (const candidate of discovered.candidates) {
    if (await runtime.service.findImportedItem(runtime.context, candidate.sourceId)) {
      candidate.status = "already-imported";
    }
  }
  const reports = discovered.candidates.map(migrationCandidateReport);
  return {
    candidates: reports,
    unknown: discovered.unknown,
    summary: {
      ready: reports.filter((candidate) => candidate.status === "ready").length,
      alreadyImported: reports.filter((candidate) => candidate.status === "already-imported").length,
      conflicts: reports.filter((candidate) => candidate.conflictGroupId).length,
      duplicates: reports.filter((candidate) => candidate.duplicateSourceId).length,
      reviewRequired: discovered.unknown.length,
    },
  };
}

export async function importVaultMigrationCandidate(
  runtime: MigrationRuntime,
  candidate: VaultMigrationCandidate,
): Promise<VaultMigrationImportRecord> {
  try {
    const found = await findImportedCandidateItem(runtime.service, runtime.context, candidate);
    const existing = found?.item;
    const sameMaterial = await runtime.service.findItemsWithMaterial(runtime.context, candidate.material);
    const sameKeyCanonical = sameMaterial.find((item) =>
      isSameEnvironmentKey(item, candidate, runtime.context.projectId),
    );
    const duplicate = sameMaterial.find(
      (item) => item.id !== existing?.id && !isSameEnvironmentKey(item, candidate, runtime.context.projectId),
    );
    const metadata = desiredMetadata(candidate, (runtime.now ?? Date.now)(), duplicate?.id);
    let item: VaultStoredItem;
    let status: VaultMigrationImportRecord["status"];
    if (existing && sameMaterial.some((match) => match.id === existing.id)) {
      const mergedMetadata = mergeLegacyMetadata(existing, metadata);
      item =
        JSON.stringify(mergedMetadata) === JSON.stringify(existing.metadata)
          ? existing
          : await runtime.service.updateItemMetadata(runtime.context, existing.id, mergedMetadata);
      status = "already-imported";
    } else if (sameKeyCanonical) {
      if (existing) {
        const rotated = await runtime.service.replaceItem(runtime.context, existing.id, {
          metadata: mergeLegacyMetadata(existing, metadata),
          material: candidate.material,
        });
        item = await runtime.service.mergeImportedDuplicateItem(runtime.context, {
          sourceItemId: sameKeyCanonical.id,
          targetItemId: rotated.id,
          targetMetadata: mergeLegacyMetadata(rotated, sameKeyCanonical.metadata),
        });
        status = "rotated";
      } else {
        const mergedMetadata = mergeLegacyMetadata(sameKeyCanonical, metadata);
        item =
          JSON.stringify(mergedMetadata) === JSON.stringify(sameKeyCanonical.metadata)
            ? sameKeyCanonical
            : await runtime.service.updateItemMetadata(runtime.context, sameKeyCanonical.id, mergedMetadata);
        status = "imported";
      }
    } else if (existing) {
      const sources = listVaultProvenanceSources(existing.metadata.provenance);
      if (sources.length > 1) {
        await runtime.service.updateItemMetadata(
          runtime.context,
          existing.id,
          removeVaultProvenanceSource(existing.metadata, found?.sourceId ?? candidate.sourceId),
        );
        item = await runtime.service.createItem(runtime.context, {
          metadata,
          material: candidate.material,
          creator: {
            principalType: "agent",
            principalId: "main",
            projectId: runtime.context.projectId,
          },
          initialAccess: "creator",
        });
      } else {
        item = await runtime.service.replaceItem(runtime.context, existing.id, {
          metadata: mergeLegacyMetadata(existing, metadata),
          material: candidate.material,
        });
      }
      status = "rotated";
    } else {
      item = await runtime.service.createItem(runtime.context, {
        metadata,
        material: candidate.material,
        creator: {
          principalType: "agent",
          principalId: "main",
          projectId: runtime.context.projectId,
        },
        initialAccess: "creator",
      });
      status = "imported";
    }
    await ensureMigrationGrants({
      service: runtime.service,
      context: runtime.context,
      item,
      candidate,
    });
    return {
      sourceId: candidate.sourceId,
      sourceType: candidate.sourceType,
      sourceName: candidate.sourceName,
      providers: [...candidate.providers],
      ref: { source: "vault", provider: "player-one", id: item.id },
      status,
      conflictGroupId: candidate.conflictGroupId,
      duplicateOf:
        duplicate && duplicate.id !== item.id
          ? { source: "vault", provider: "player-one", id: duplicate.id }
          : undefined,
    };
  } catch {
    return {
      sourceId: candidate.sourceId,
      sourceType: candidate.sourceType,
      sourceName: candidate.sourceName,
      providers: [...candidate.providers],
      status: "failed",
      conflictGroupId: candidate.conflictGroupId,
      error: "vault_unavailable",
    };
  }
}

export async function importProviderEnvironmentMigration(
  runtime: MigrationRuntime,
): Promise<VaultMigrationImportResult> {
  const { candidates } = discoverProviderCredentialCandidates(runtime);
  const records: VaultMigrationImportRecord[] = [];
  // Deliberately serial: deterministic duplicate links and stable provider order.
  for (const candidate of candidates) {
    records.push(await importVaultMigrationCandidate(runtime, candidate));
  }
  return {
    records,
    summary: {
      imported: records.filter((record) => record.status === "imported").length,
      "already-imported": records.filter((record) => record.status === "already-imported").length,
      rotated: records.filter((record) => record.status === "rotated").length,
      failed: records.filter((record) => record.status === "failed").length,
    },
  };
}

import {
  listVaultProvenanceSources,
  mergeVaultProvenanceSources,
  removeVaultProvenanceSource,
} from "../provenance.js";
import type { VaultService } from "../service.js";
import type {
  VaultAction,
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemMetadata,
  VaultPrincipalType,
  VaultStoredItem,
} from "../types.js";
import {
  discoverProviderCredentialCandidates,
  type ProviderCredentialDiscoveryInput,
} from "./provider-credentials.js";
import { migrationCandidateReport } from "./provider-env.js";
import type {
  VaultMigrationCandidate,
  VaultMigrationImportRecord,
  VaultMigrationImportResult,
  VaultMigrationScanResult,
} from "./types.js";

type MigrationRuntime = ProviderCredentialDiscoveryInput & {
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
  if (!ENVIRONMENT_SOURCE_TYPES.has(candidate.sourceType)) return false;
  if (
    item.projectId !== projectId ||
    item.accessMode !== "owner-managed" ||
    item.metadata.kind !== candidate.kind ||
    item.metadata.exposure !== "legacy-exposed"
  ) {
    return false;
  }
  return listVaultProvenanceSources(item.metadata.provenance).some(
    (source) =>
      ENVIRONMENT_SOURCE_TYPES.has(source.sourceType) && source.sourceName === candidate.sourceName,
  );
}

function desiredMetadata(
  candidate: VaultMigrationCandidate,
  now: number,
  duplicateOf?: string,
): VaultItemMetadata {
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

function mergeLegacyMetadata(
  existing: VaultStoredItem,
  desired: VaultItemMetadata,
): VaultItemMetadata {
  const existingProvenance = existing.metadata.provenance;
  const desiredProvenance = desired.provenance;
  const provenance = desiredProvenance
    ? {
        ...desiredProvenance,
        ...existingProvenance,
        sourceType: existingProvenance?.sourceType ?? desiredProvenance.sourceType,
        sourceId: existingProvenance?.sourceId ?? desiredProvenance.sourceId,
        sourceName: existingProvenance?.sourceName ?? desiredProvenance.sourceName,
        consumers: [
          ...new Set([
            ...(existingProvenance?.consumers ?? []),
            ...(desiredProvenance.consumers ?? []),
          ]),
        ],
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
export async function repairProviderEnvironmentMigrationAccess(runtime: {
  service: VaultService;
  context: VaultAuthorizationContext;
}): Promise<{ itemsUpdated: number; grantsAdded: number }> {
  const items = await runtime.service.listItems(runtime.context);
  let itemsUpdated = 0;
  let grantsAdded = 0;
  for (const item of items) {
    const environmentImported = listVaultProvenanceSources(item.metadata.provenance).some(
      (source) => ENVIRONMENT_SOURCE_TYPES.has(source.sourceType),
    );
    if (
      !environmentImported ||
      item.status === "deleted" ||
      item.accessMode !== "owner-managed" ||
      item.metadata.exposure !== "legacy-exposed"
    ) {
      continue;
    }
    const consumers = [
      ...new Set(
        (item.metadata.provenance?.consumers ?? [])
          .map((consumer) => consumer.trim())
          .filter(Boolean),
      ),
    ];
    const added = await ensureGlobalMigrationGrants({
      service: runtime.service,
      context: runtime.context,
      item,
      desired: [
        {
          principalType: "trusted-agents",
          actions: ["discover", "use"],
        },
        ...consumers.map((consumer) => ({
          principalType: "integration" as const,
          principalId: consumer,
          actions: ["use" as const],
        })),
      ],
    });
    if (added > 0) {
      itemsUpdated += 1;
    }
    grantsAdded += added;
  }
  return { itemsUpdated, grantsAdded };
}

export async function scanProviderEnvironmentMigration(
  runtime: MigrationRuntime,
): Promise<VaultMigrationScanResult> {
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
      alreadyImported: reports.filter((candidate) => candidate.status === "already-imported")
        .length,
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
    const existing = await runtime.service.findImportedItem(runtime.context, candidate.sourceId);
    const sameMaterial = await runtime.service.findItemsWithMaterial(
      runtime.context,
      candidate.material,
    );
    const sameKeyCanonical = sameMaterial.find((item) =>
      isSameEnvironmentKey(item, candidate, runtime.context.projectId),
    );
    const duplicate = sameMaterial.find(
      (item) =>
        item.id !== existing?.id &&
        !isSameEnvironmentKey(item, candidate, runtime.context.projectId),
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
            : await runtime.service.updateItemMetadata(
                runtime.context,
                sameKeyCanonical.id,
                mergedMetadata,
              );
        status = "imported";
      }
    } else if (existing) {
      const sources = listVaultProvenanceSources(existing.metadata.provenance);
      if (sources.length > 1) {
        await runtime.service.updateItemMetadata(
          runtime.context,
          existing.id,
          removeVaultProvenanceSource(existing.metadata, candidate.sourceId),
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
      ref: { source: "vault", provider: "easy", id: item.id },
      status,
      conflictGroupId: candidate.conflictGroupId,
      duplicateOf:
        duplicate && duplicate.id !== item.id
          ? { source: "vault", provider: "easy", id: duplicate.id }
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

function importedEnvironmentKeyName(item: VaultStoredItem): string | undefined {
  const names = new Set(
    listVaultProvenanceSources(item.metadata.provenance)
      .filter((source) => ENVIRONMENT_SOURCE_TYPES.has(source.sourceType))
      .map((source) => source.sourceName)
      .filter((name): name is string => Boolean(name)),
  );
  return names.size === 1 ? [...names][0] : undefined;
}

function migrationGrantSignature(grants: readonly VaultGrant[]): string {
  return JSON.stringify(
    grants
      .map((grant) => [
        grant.principalType,
        grant.principalId ?? "",
        grant.projectId ?? "",
        grant.effect,
        [...grant.actions].sort(),
        grant.expiresAt ?? null,
      ])
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  );
}

function preferredCanonicalOrder(left: VaultStoredItem, right: VaultStoredItem): number {
  const rank = (item: VaultStoredItem) =>
    listVaultProvenanceSources(item.metadata.provenance).some(
      (source) => source.sourceType === "process-env",
    )
      ? 0
      : 1;
  return (
    rank(left) - rank(right) || left.createdAt - right.createdAt || left.id.localeCompare(right.id)
  );
}

/** Retires exact process/config ENV duplicates created by older migration builds. */
export async function deduplicateProviderEnvironmentMigrationItems(runtime: {
  service: VaultService;
  context: VaultAuthorizationContext;
}): Promise<{ merged: number }> {
  const items = await runtime.service.listItems(runtime.context);
  const groups = new Map<string, VaultStoredItem[]>();
  await Promise.all(
    items.map(async (item) => {
      const sourceName = importedEnvironmentKeyName(item);
      if (!sourceName || item.status !== "active" || item.metadata.exposure !== "legacy-exposed") {
        return;
      }
      const grants = await runtime.service.listItemGrants(runtime.context, item.id);
      const key = JSON.stringify([
        sourceName,
        item.materialFingerprint,
        item.projectId ?? "",
        item.accessMode,
        item.metadata.kind,
        item.expiresAt ?? null,
        item.policyEpoch,
        item.creator.principalType,
        item.creator.principalId ?? "",
        item.creator.projectId ?? "",
        migrationGrantSignature(grants),
      ]);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }),
  );

  let merged = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [first, ...duplicates] = group.toSorted(preferredCanonicalOrder);
    let canonical = first;
    for (const duplicate of duplicates) {
      canonical = await runtime.service.mergeImportedDuplicateItem(runtime.context, {
        sourceItemId: duplicate.id,
        targetItemId: canonical.id,
        targetMetadata: mergeLegacyMetadata(canonical, duplicate.metadata),
      });
      merged += 1;
    }
  }
  return { merged };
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

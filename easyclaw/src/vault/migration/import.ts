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
  const provenance = desired.provenance
    ? {
        ...existing.metadata.provenance,
        ...desired.provenance,
        sourceType: desired.provenance.sourceType,
      }
    : existing.metadata.provenance;
  return {
    ...existing.metadata,
    exposure: "legacy-exposed",
    tags: [...new Set([...existing.metadata.tags, ...desired.tags])],
    aliases: [...new Set([...existing.metadata.aliases, ...desired.aliases])],
    provenance,
  };
}

function grantCovers(
  grant: VaultGrant,
  desired: {
    principalType: VaultPrincipalType;
    principalId?: string;
    actions: VaultAction[];
  },
): boolean {
  return (
    grant.effect === "allow" &&
    grant.principalType === desired.principalType &&
    grant.principalId === desired.principalId &&
    grant.projectId === undefined &&
    desired.actions.every((action) => grant.actions.includes(action)) &&
    (grant.expiresAt === undefined || grant.expiresAt > Date.now())
  );
}

async function ensureMigrationGrants(params: {
  service: VaultService;
  context: VaultAuthorizationContext;
  item: VaultStoredItem;
  candidate: VaultMigrationCandidate;
}): Promise<void> {
  const desired: Array<{
    principalType: VaultPrincipalType;
    principalId?: string;
    actions: VaultAction[];
  }> = [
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
  const existing = await params.service.listItemGrants(params.context, params.item.id);
  for (const grant of desired) {
    if (existing.some((entry) => grantCovers(entry, grant))) continue;
    await params.service.grantItem(params.context, {
      itemId: params.item.id,
      ...grant,
    });
  }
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
    const duplicate = sameMaterial.find((item) => item.id !== existing?.id);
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
    } else if (existing) {
      item = await runtime.service.replaceItem(runtime.context, existing.id, {
        metadata,
        material: candidate.material,
      });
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
      duplicateOf: duplicate ? { source: "vault", provider: "easy", id: duplicate.id } : undefined,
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

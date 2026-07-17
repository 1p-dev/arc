import { timingSafeEqual } from "crypto";
import { readdir, readFile, stat, unlink } from "fs/promises";
import path from "path";
import type {
  VaultAuthorizationContext,
  VaultMigrationClaim,
  VaultService,
  VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import {
  credentialsRoot,
  USER_PROMPT_CREDENTIAL_NAME_RE,
} from "./user-prompt-credentials.js";
import {
  saveUserPromptVaultCredential,
  userPromptVaultSourceId,
} from "./user-prompt-vault.js";

const MAX_LEGACY_CREDENTIAL_BYTES = 1024 * 1024;
const REQUIRED_TRUSTED_ACTIONS = ["discover", "use", "read"] as const;

type LegacyArtifact = {
  name: string;
  canonicalName: string;
  fileName: string;
  filePath: string;
  artifact: "active" | "temporary";
  size: number;
  mode?: number;
};

export interface LegacyUserPromptMigrationRecord {
  name: string;
  artifact: "active" | "temporary" | "unknown";
  size?: number;
  status:
    | "ready"
    | "review-required"
    | "imported"
    | "already-imported"
    | "rotated"
    | "removed"
    | "failed";
  reason?: "name-collision" | "unsupported-file" | "too-large" | "empty" | "verification-failed";
  ref?: { source: "vault"; provider: "easy"; id: string };
}

export interface LegacyUserPromptMigrationResult {
  records: LegacyUserPromptMigrationRecord[];
  summary: Record<string, number>;
}

export const AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID = "legacy-user-prompt-v1";

export type AutomaticUserPromptMigrationResult =
  | { status: "already-complete" }
  | { status: "completed"; removed: number; reviewRequired: number }
  | {
      status: "deferred";
      reason: "migration-in-progress" | "migration-failed";
      failed: number;
    };

function summarize(records: LegacyUserPromptMigrationRecord[]): Record<string, number> {
  return records.reduce<Record<string, number>>((summary, record) => {
    summary[record.status] = (summary[record.status] ?? 0) + 1;
    return summary;
  }, {});
}

async function discoverArtifacts(root = credentialsRoot()): Promise<{
  ready: LegacyArtifact[];
  records: LegacyUserPromptMigrationRecord[];
}> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ready: [], records: [] };
    throw error;
  }

  const artifacts: LegacyArtifact[] = [];
  const records: LegacyUserPromptMigrationRecord[] = [];
  for (const entry of entries) {
    let name: string | undefined;
    let artifact: LegacyArtifact["artifact"] = "active";
    if (entry.name.endsWith(".tmp")) {
      const base = entry.name.slice(0, -4);
      if (USER_PROMPT_CREDENTIAL_NAME_RE.test(base)) {
        name = base;
        artifact = "temporary";
      }
    } else if (USER_PROMPT_CREDENTIAL_NAME_RE.test(entry.name)) {
      name = entry.name;
    }
    if (!name || !entry.isFile()) {
      records.push({
        name: entry.name,
        artifact: "unknown",
        status: "review-required",
        reason: "unsupported-file",
      });
      continue;
    }
    const filePath = path.join(root, entry.name);
    const metadata = await stat(filePath);
    artifacts.push({
      name,
      canonicalName: name.toLocaleLowerCase(),
      fileName: entry.name,
      filePath,
      artifact,
      size: metadata.size,
      mode: process.platform === "win32" ? undefined : metadata.mode & 0o777,
    });
  }

  const groups = new Map<string, LegacyArtifact[]>();
  for (const artifact of artifacts) {
    const group = groups.get(artifact.canonicalName) ?? [];
    group.push(artifact);
    groups.set(artifact.canonicalName, group);
  }

  const ready: LegacyArtifact[] = [];
  for (const group of groups.values()) {
    if (group.length !== 1) {
      for (const artifact of group) {
        records.push({
          name: artifact.name,
          artifact: artifact.artifact,
          size: artifact.size,
          status: "review-required",
          reason: "name-collision",
        });
      }
      continue;
    }
    const artifact = group[0];
    if (artifact.size > MAX_LEGACY_CREDENTIAL_BYTES) {
      records.push({
        name: artifact.name,
        artifact: artifact.artifact,
        size: artifact.size,
        status: "review-required",
        reason: "too-large",
      });
      continue;
    }
    ready.push(artifact);
    records.push({
      name: artifact.name,
      artifact: artifact.artifact,
      size: artifact.size,
      status: "ready",
    });
  }
  return { ready, records };
}

async function currentMaterial(
  service: VaultService,
  context: VaultAuthorizationContext,
  item: VaultStoredItem | undefined,
): Promise<Buffer | undefined> {
  if (!item) return undefined;
  const result = await service.getItem(context, { itemId: item.id, mode: "read" });
  return result.mode === "read" ? result.value : undefined;
}

function buffersEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

async function ensureTrustedAgentsGrant(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const grants = await service.listItemGrants(context, itemId);
  const exists = grants.some(
    (grant) =>
      grant.principalType === "trusted-agents" &&
      REQUIRED_TRUSTED_ACTIONS.every((action) =>
        grant.actions.includes(action as "discover" | "use" | "read"),
      ),
  );
  if (exists) return;
  await service.grantItem(context, {
    itemId,
    principalType: "trusted-agents",
    actions: [...REQUIRED_TRUSTED_ACTIONS],
  });
}

export async function scanLegacyUserPromptCredentials(
  options: { root?: string } = {},
): Promise<LegacyUserPromptMigrationResult> {
  const { records } = await discoverArtifacts(options.root);
  return { records, summary: summarize(records) };
}

export async function importLegacyUserPromptCredentials(input: {
  service: VaultService;
  context: VaultAuthorizationContext;
  root?: string;
}): Promise<LegacyUserPromptMigrationResult> {
  const { ready, records: discoveryRecords } = await discoverArtifacts(input.root);
  const blockedNames = new Set(
    discoveryRecords.filter((record) => record.status === "review-required").map((record) => record.name),
  );
  const records = discoveryRecords.filter((record) => blockedNames.has(record.name));

  for (const artifact of ready) {
    let legacyMaterial: Buffer | undefined;
    let vaultMaterial: Buffer | undefined;
    try {
      legacyMaterial = await readFile(artifact.filePath);
      if (legacyMaterial.length === 0) {
        records.push({
          name: artifact.name,
          artifact: artifact.artifact,
          size: 0,
          status: "review-required",
          reason: "empty",
        });
        continue;
      }
      const existing = await input.service.findImportedItem(
        input.context,
        userPromptVaultSourceId(artifact.canonicalName),
      );
      vaultMaterial = await currentMaterial(input.service, input.context, existing);
      if (vaultMaterial && buffersEqual(vaultMaterial, legacyMaterial)) {
        await ensureTrustedAgentsGrant(input.service, input.context, existing!.id);
        records.push({
          name: artifact.name,
          artifact: artifact.artifact,
          size: artifact.size,
          status: "already-imported",
          ref: { source: "vault", provider: "easy", id: existing!.id },
        });
        continue;
      }

      const saved = await saveUserPromptVaultCredential(
        {
          name: artifact.canonicalName,
          value: legacyMaterial.toString("utf8"),
          title: artifact.name,
          description: "Credential migrated from the legacy persisted user prompt store.",
          tags: ["legacy", "migration"],
          aliases: [artifact.name],
          importedAt: Date.now(),
        },
        { service: input.service, context: input.context },
      );
      await ensureTrustedAgentsGrant(input.service, input.context, saved.item.id);
      records.push({
        name: artifact.name,
        artifact: artifact.artifact,
        size: artifact.size,
        status: existing ? "rotated" : "imported",
        ref: saved.ref,
      });
    } catch {
      records.push({
        name: artifact.name,
        artifact: artifact.artifact,
        size: artifact.size,
        status: "failed",
      });
    } finally {
      legacyMaterial?.fill(0);
      vaultMaterial?.fill(0);
    }
  }

  return { records, summary: summarize(records) };
}

export async function cutoverLegacyUserPromptCredentials(input: {
  service: VaultService;
  context: VaultAuthorizationContext;
  root?: string;
}): Promise<LegacyUserPromptMigrationResult> {
  await importLegacyUserPromptCredentials(input);
  const { ready, records: discoveryRecords } = await discoverArtifacts(input.root);
  const records = discoveryRecords.filter((record) => record.status === "review-required");

  for (const artifact of ready) {
    let legacyMaterial: Buffer | undefined;
    let vaultMaterial: Buffer | undefined;
    try {
      legacyMaterial = await readFile(artifact.filePath);
      const item = await input.service.findImportedItem(
        input.context,
        userPromptVaultSourceId(artifact.canonicalName),
      );
      vaultMaterial = await currentMaterial(input.service, input.context, item);
      if (!item || !vaultMaterial || !buffersEqual(vaultMaterial, legacyMaterial)) {
        records.push({
          name: artifact.name,
          artifact: artifact.artifact,
          size: artifact.size,
          status: "review-required",
          reason: "verification-failed",
        });
        continue;
      }
      await unlink(artifact.filePath);
      records.push({
        name: artifact.name,
        artifact: artifact.artifact,
        size: artifact.size,
        status: "removed",
        ref: { source: "vault", provider: "easy", id: item.id },
      });
    } catch {
      records.push({
        name: artifact.name,
        artifact: artifact.artifact,
        size: artifact.size,
        status: "failed",
      });
    } finally {
      legacyMaterial?.fill(0);
      vaultMaterial?.fill(0);
    }
  }

  return { records, summary: summarize(records) };
}

/** Runs the plaintext saved-value cutover once during plugin boot. */
export async function runAutomaticLegacyUserPromptCredentialMigration(input: {
  service: VaultService;
  context: VaultAuthorizationContext;
  root?: string;
  claimMigration: (id: string) => Promise<VaultMigrationClaim>;
  completeMigration: (id: string, token: string) => Promise<void>;
  releaseMigration: (id: string, token: string) => Promise<void>;
}): Promise<AutomaticUserPromptMigrationResult> {
  const claim = await input.claimMigration(AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID);
  if (claim.status === "complete") {
    return { status: "already-complete" };
  }
  if (claim.status === "busy") {
    return { status: "deferred", reason: "migration-in-progress", failed: 0 };
  }
  let release = true;
  try {
    const report = await cutoverLegacyUserPromptCredentials(input);
    const failed = report.summary.failed ?? 0;
    if (failed > 0) return { status: "deferred", reason: "migration-failed", failed };
    await input.completeMigration(AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID, claim.token);
    release = false;
    return {
      status: "completed",
      removed: report.summary.removed ?? 0,
      reviewRequired: report.summary["review-required"] ?? 0,
    };
  } finally {
    if (release) {
      await input
        .releaseMigration(AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID, claim.token)
        .catch(() => undefined);
    }
  }
}

import { timingSafeEqual } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import {
  getVaultService,
  type VaultAuthorizationContext,
  type VaultItemMetadata,
  type VaultService,
  type VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import { statePath } from "./openclaw-paths.js";

const SOURCE_TYPE = "fold-source";
let migrationPromise: Promise<void> | null = null;
let mutationQueue: Promise<void> = Promise.resolve();

export function resetFoldSourceCredentialStoreForTests(): void {
  migrationPromise = null;
  mutationQueue = Promise.resolve();
}

function validateSourceId(sourceId: string): string {
  const value = sourceId.trim();
  if (!value || value.length > 256 || value.includes("\0")) {
    throw new Error("invalid_fold_source_id");
  }
  return value;
}

function sourceIdentity(sourceId: string): string {
  return `${SOURCE_TYPE}:${sourceId}`;
}

function integrationId(sourceId: string): string {
  return `fold-source:${sourceId}`;
}

function operatorContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "fold-sources",
    operator: true,
    consumer: "fold-sources",
    purpose,
  };
}

function integrationContext(sourceId: string): VaultAuthorizationContext {
  const principalId = integrationId(sourceId);
  return {
    principalType: "integration",
    principalId,
    consumer: principalId,
    purpose: "authenticate a Fold source",
  };
}

async function withMutation<T>(operation: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = mutationQueue;
  mutationQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function ensureGrant(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
  sourceId: string,
): Promise<void> {
  const principalId = integrationId(sourceId);
  const grants = await service.listItemGrants(context, itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "integration" &&
        grant.principalId === principalId &&
        grant.actions.includes("use"),
    )
  ) return;
  await service.grantItem(context, {
    itemId,
    principalType: "integration",
    principalId,
    actions: ["use"],
  });
}

async function saveCredential(
  service: VaultService,
  sourceId: string,
  apiKey: string,
  importedAt?: number,
): Promise<VaultStoredItem> {
  const id = validateSourceId(sourceId);
  const value = apiKey.trim();
  if (!value) throw new Error("fold_source_api_key_required");
  const context = operatorContext("store a Fold source credential");
  const existing = await service.findImportedItem(context, sourceIdentity(id));
  const metadata: VaultItemMetadata = {
    kind: "api-key",
    title: existing?.metadata.title ?? `Fold source ${id}`,
    description: existing?.metadata.description ?? `API credential for the Fold source ${id}.`,
    tags: [...new Set([...(existing?.metadata.tags ?? []), "fold", "context-source"])],
    aliases: [...new Set([...(existing?.metadata.aliases ?? []), id])],
    provenance: {
      ...existing?.metadata.provenance,
      sourceType: SOURCE_TYPE,
      sourceId: sourceIdentity(id),
      sourceName: id,
      provider: "fold",
      consumers: [integrationId(id)],
      importedAt: importedAt ?? existing?.metadata.provenance?.importedAt,
    },
  };
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = existing
      ? await service.replaceItem(context, existing.id, { metadata, material })
      : await service.createItem(context, { metadata, material });
  } finally {
    material.fill(0);
  }
  await ensureGrant(service, context, item.id, id);
  return item;
}

async function migrateLegacyStore(): Promise<void> {
  const legacyPath = statePath("credentials", "fold-sources.json");
  let credentials: Record<string, string>; // secret-scan-ok
  try {
    const parsed = JSON.parse(await readFile(legacyPath, "utf8")) as {
      version?: unknown;
      credentials?: unknown;
    };
    if (
      parsed.version !== 1 ||
      !parsed.credentials ||
      typeof parsed.credentials !== "object" ||
      Array.isArray(parsed.credentials) ||
      Object.values(parsed.credentials).some((value) => typeof value !== "string")
    ) throw new Error("fold_source_credentials_invalid");
    credentials = parsed.credentials as Record<string, string>; // secret-scan-ok
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const service = await getVaultService();
  const context = operatorContext("verify Fold source credential migration");
  for (const [sourceId, apiKey] of Object.entries(credentials)) {
    const item = await saveCredential(service, sourceId, apiKey, Date.now());
    const result = await service.getItem(context, { itemId: item.id, mode: "read" });
    if (result.mode !== "read") throw new Error("fold_source_migration_verification_failed");
    const expected = Buffer.from(apiKey.trim(), "utf8");
    try {
      if (
        result.value.length !== expected.length ||
        !timingSafeEqual(result.value, expected)
      ) throw new Error("fold_source_migration_verification_failed");
    } finally {
      result.value.fill(0);
      expected.fill(0);
    }
  }
  await unlink(legacyPath);
}

async function readyService(): Promise<VaultService> {
  if (!migrationPromise) {
    migrationPromise = withMutation(migrateLegacyStore).catch((error) => {
      migrationPromise = null;
      throw error;
    });
  }
  await migrationPromise;
  return getVaultService();
}

export async function hasFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  return Boolean(
    await service.findImportedItem(operatorContext("check Fold source credential"), sourceIdentity(id)),
  );
}

export async function listFoldSourceCredentialIds(
  sourceIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = sourceIds.map(validateSourceId);
  if (ids.length === 0) return new Set();
  const service = await readyService();
  const context = operatorContext("list Fold source credentials");
  const found = await Promise.all(
    ids.map(async (id) => ({
      id,
      present: Boolean(await service.findImportedItem(context, sourceIdentity(id))),
    })),
  );
  return new Set(found.filter((entry) => entry.present).map((entry) => entry.id));
}

export async function readFoldSourceCredential(sourceId: string): Promise<string | null> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  const item = await service.findImportedItem(
    operatorContext("locate Fold source credential"),
    sourceIdentity(id),
  );
  if (!item || item.status !== "active") return null;
  const value = await service.resolveForIntegration(integrationContext(id), item.id);
  try {
    return value.toString("utf8");
  } finally {
    value.fill(0);
  }
}

export async function setFoldSourceCredential(sourceId: string, apiKey: string): Promise<void> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  await withMutation(async () => {
    await saveCredential(service, id, apiKey);
  });
}

export async function deleteFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  return withMutation(async () => {
    const context = operatorContext("delete Fold source credential");
    const item = await service.findImportedItem(context, sourceIdentity(id));
    if (!item) return false;
    await service.deleteItem(context, item.id);
    return true;
  });
}

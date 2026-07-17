/** Encrypted vault backing for long-lived dynamic-tool secrets. */

import { timingSafeEqual } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import {
  getVaultService,
  type VaultAuthorizationContext,
  type VaultItemMetadata,
  type VaultService,
  type VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import { getStateDir } from "../tools/debug-utils.js";

const SOURCE_TYPE = "dynamic-tool-secret";
const INTEGRATION_ID = "dynamic-tools";

interface LegacySecretEntry {
  value: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  createdBy?: string;
  description?: string;
}

let legacyMigration: Promise<void> | null = null;

export function resetDynamicToolSecretStoreForTests(): void {
  legacyMigration = null;
}

function sourceId(name: string): string {
  return `${SOURCE_TYPE}:${name}`;
}

function validateName(name: string): string {
  const normalized = name.trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(normalized)) {
    throw new Error(`invalid secret name '${name}' (must match /^[a-z][a-z0-9_]{1,63}$/)`);
  }
  return normalized;
}

function operatorContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "dynamic-tools",
    operator: true,
    consumer: "dynamic-tools",
    purpose,
  };
}

function integrationContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: INTEGRATION_ID,
    consumer: INTEGRATION_ID,
    purpose,
  };
}

function legacyFilePath(): string {
  return path.join(getStateDir(), "tool-secrets.json");
}

async function ensureIntegrationGrant(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const grants = await service.listItemGrants(context, itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "integration" &&
        grant.principalId === INTEGRATION_ID &&
        grant.actions.includes("use"),
    )
  ) return;
  await service.grantItem(context, {
    itemId,
    principalType: "integration",
    principalId: INTEGRATION_ID,
    actions: ["use"],
  });
}

async function saveSecret(
  service: VaultService,
  params: {
    name: string;
    value: string;
    createdBy: string;
    description?: string;
    importedAt?: number;
  },
): Promise<VaultStoredItem> {
  const name = validateName(params.name);
  if (typeof params.value !== "string" || params.value.length === 0) {
    throw new Error("secret value must be a non-empty string");
  }
  const context = operatorContext("store a dynamic-tool secret");
  const existing = await service.findImportedItem(context, sourceId(name));
  const metadata: VaultItemMetadata = {
    kind: "api-key",
    title: existing?.metadata.title ?? name,
    description: params.description ?? existing?.metadata.description,
    tags: [...new Set([...(existing?.metadata.tags ?? []), "dynamic-tool", "tool-secret"])],
    aliases: [...new Set([...(existing?.metadata.aliases ?? []), name])],
    provenance: {
      ...existing?.metadata.provenance,
      sourceType: SOURCE_TYPE,
      sourceId: sourceId(name),
      sourceName: name,
      accountHint: params.createdBy,
      consumers: [INTEGRATION_ID],
      importedAt: params.importedAt ?? existing?.metadata.provenance?.importedAt,
    },
  };
  const material = Buffer.from(params.value, "utf8");
  let item: VaultStoredItem;
  try {
    item = existing
      ? await service.replaceItem(context, existing.id, { metadata, material })
      : await service.createItem(context, { metadata, material });
  } finally {
    material.fill(0);
  }
  await ensureIntegrationGrant(service, context, item.id);
  return item;
}

async function migrateLegacyStore(): Promise<void> {
  let parsed: { secrets?: Record<string, LegacySecretEntry> };
  try {
    parsed = JSON.parse(await readFile(legacyFilePath(), "utf8")) as {
      secrets?: Record<string, LegacySecretEntry>;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const entries = Object.entries(parsed.secrets ?? {});
  if (entries.length === 0) {
    await unlink(legacyFilePath()).catch(() => {});
    return;
  }
  const service = await getVaultService();
  const context = operatorContext("verify dynamic-tool secret migration");
  for (const [name, entry] of entries) {
    if (!entry || typeof entry.value !== "string" || !entry.value) {
      throw new Error(`legacy dynamic-tool secret '${name}' is invalid`);
    }
    const item = await saveSecret(service, {
      name,
      value: entry.value,
      createdBy: entry.createdBy ?? "legacy",
      description: entry.description,
      importedAt: entry.createdAt ? Date.parse(entry.createdAt) || Date.now() : Date.now(),
    });
    const result = await service.getItem(context, { itemId: item.id, mode: "read" });
    if (result.mode !== "read") throw new Error("dynamic-tool migration verification failed");
    const expected = Buffer.from(entry.value, "utf8");
    try {
      if (
        result.value.length !== expected.length ||
        !timingSafeEqual(result.value, expected)
      ) throw new Error("dynamic-tool migration verification failed");
    } finally {
      result.value.fill(0);
      expected.fill(0);
    }
  }
  await unlink(legacyFilePath());
}

async function readyService(): Promise<VaultService> {
  if (!legacyMigration) {
    legacyMigration = migrateLegacyStore().catch((error) => {
      legacyMigration = null;
      throw error;
    });
  }
  await legacyMigration;
  return getVaultService();
}

/** Boot primer retained for the plugin's synchronous cache-primer hook. */
export function loadSecretStoreCache(): void {
  void readyService().catch(() => {
    // First real access retries and surfaces the migration or key-provider error.
  });
}

/** Check whether a secret exists without exposing its value. */
export async function hasSecret(name: string): Promise<boolean> {
  const normalized = validateName(name);
  const service = await readyService();
  return Boolean(
    await service.findImportedItem(operatorContext("check dynamic-tool secret"), sourceId(normalized)),
  );
}

/** List names and non-secret metadata only. */
export async function listSecretNames(): Promise<Array<{
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  description?: string;
}>> {
  const service = await readyService();
  const items = await service.listItems(operatorContext("list dynamic-tool secrets"));
  return items
    .filter((item) => item.metadata.provenance?.sourceType === SOURCE_TYPE)
    .map((item) => ({
      name: item.metadata.provenance?.sourceName ?? item.metadata.title,
      createdAt: new Date(item.createdAt).toISOString(),
      lastUsedAt: null,
      ...(item.metadata.description ? { description: item.metadata.description } : {}),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** Resolve only the names fixed in a dynamic-tool definition. */
export async function resolveSecrets(names: string[]): Promise<Record<string, string>> {
  const service = await readyService();
  const out: Record<string, string> = {};
  for (const rawName of names) {
    const name = validateName(rawName);
    const item = await service.findImportedItem(
      operatorContext("locate a dynamic-tool secret"),
      sourceId(name),
    );
    if (!item || item.status !== "active") continue;
    const value = await service.resolveForIntegration(
      integrationContext(`execute dynamic tool with ${name}`),
      item.id,
    );
    try {
      out[name] = value.toString("utf8");
    } finally {
      value.fill(0);
    }
  }
  return out;
}

export async function setSecret(params: {
  name: string;
  value: string;
  createdBy: string;
  description?: string;
}): Promise<void> {
  const service = await readyService();
  await saveSecret(service, params);
}

export async function deleteSecret(name: string): Promise<boolean> {
  const normalized = validateName(name);
  const service = await readyService();
  const context = operatorContext("delete a dynamic-tool secret");
  const item = await service.findImportedItem(context, sourceId(normalized));
  if (!item) return false;
  await service.deleteItem(context, item.id);
  return true;
}

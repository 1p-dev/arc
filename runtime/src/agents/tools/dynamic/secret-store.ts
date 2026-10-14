/**
 * Encrypted vault backing for long-lived dynamic-tool secrets.
 *
 * A dynamic-tool secret is a NAMED SLOT over a vault item, never a copy of its
 * material: `tool_secret_set` attaches an alias to an item the operator
 * captured through the isolated browser-to-gateway path, and the executor
 * resolves only the slot names a definition literally references. Nothing here
 * but `resolveSecrets` returns material.
 *
 * The plaintext `tool-secrets.json` is an IMPORT SOURCE, not the store: it is
 * read once, on a legacy-compatible installation only, mirrored into the vault
 * and verified, and left where it is. A vault-native installation never opens
 * it.
 */

import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { getVaultInstallationProfile } from "../../../vault/installation-profile.js";
import { getVaultService } from "../../../vault/runtime.js";
import type { VaultService } from "../../../vault/service.js";
import type {
  VaultAuthorizationContext,
  VaultItemExposure,
  VaultItemMetadata,
  VaultRef,
  VaultStoredItem,
} from "../../../vault/types.js";

const SOURCE_TYPE = "dynamic-tool-secret";
const INTEGRATION_ID = "dynamic-tools";
const SLOT_ALIAS_PREFIX = "player-one:dynamic-tool-secret:";

interface LegacySecretEntry {
  value: string;
  createdAt?: string;
  lastUsedAt?: string | null;
  createdBy?: string;
  description?: string;
}

/**
 * The one-shot legacy import is process state, not module state, for the same
 * reason the catalogue is: reached through the plugin-sdk seam this module is
 * evaluated twice, and a per-graph promise would run the import twice --
 * concurrently, on the same vault, from two graphs that cannot see each
 * other's in-flight work.
 */
type SecretStoreState = { legacyMigration: Promise<void> | null };

const STATE_KEY = Symbol.for("player-one.dynamic-tools.secret-store.state");
const state = resolveGlobalSingleton<SecretStoreState>(STATE_KEY, () => ({ legacyMigration: null }));

export function resetDynamicToolSecretStoreForTests(): void {
  state.legacyMigration = null;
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

function operatorContext(purpose: string, projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "dynamic-tools",
    projectId,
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
  return path.join(resolvePlayerOneStateDir(), "tool-secrets.json");
}

function slotAlias(name: string): string {
  return `${SLOT_ALIAS_PREFIX}${name}`;
}

function slotNames(item: VaultStoredItem): string[] {
  const names = item.metadata.aliases
    .filter((alias) => alias.startsWith(SLOT_ALIAS_PREFIX))
    .map((alias) => alias.slice(SLOT_ALIAS_PREFIX.length))
    .filter((name) => /^[a-z][a-z0-9_]{1,63}$/.test(name));
  const provenance = item.metadata.provenance;
  if (provenance?.sourceType === SOURCE_TYPE && provenance.sourceId?.startsWith(`${SOURCE_TYPE}:`)) {
    const legacyName = provenance.sourceId.slice(SOURCE_TYPE.length + 1);
    if (/^[a-z][a-z0-9_]{1,63}$/.test(legacyName)) {
      names.push(legacyName);
    }
  }
  return [...new Set(names)];
}

async function findSlotItems(
  service: VaultService,
  context: VaultAuthorizationContext,
  name: string,
): Promise<VaultStoredItem[]> {
  return (await service.listItems(context)).filter(
    (item) => item.status !== "deleted" && slotNames(item).includes(name),
  );
}

function parseVaultRef(value: unknown): VaultRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("ref must be a native Player One VaultRef object");
  }
  const candidate = value as Record<string, unknown>;
  const keys = Object.keys(candidate);
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (
    keys.some((key) => key !== "source" && key !== "provider" && key !== "id") ||
    candidate.source !== "vault" ||
    candidate.provider !== "player-one" ||
    !id ||
    id.length > 200 ||
    // oxlint-disable-next-line no-control-regex -- a NUL or newline in a secret id is what this rejects.
    /[\r\n\0]/u.test(id)
  ) {
    throw new Error("ref must be a native Player One VaultRef object");
  }
  return { source: "vault", provider: "player-one", id };
}

function metadataWithSlot(item: VaultStoredItem, name: string, description: string | undefined): VaultItemMetadata {
  return {
    ...item.metadata,
    description: item.metadata.description ?? description,
    tags: [...new Set([...item.metadata.tags, "dynamic-tool", "tool-secret"])],
    aliases: [...new Set([...item.metadata.aliases, name, slotAlias(name)])],
  };
}

function metadataWithoutSlot(item: VaultStoredItem, name: string): VaultItemMetadata {
  const aliases = item.metadata.aliases.filter((alias) => alias !== slotAlias(name));
  const remainingSlots = aliases
    .filter((alias) => alias.startsWith(SLOT_ALIAS_PREFIX))
    .map((alias) => alias.slice(SLOT_ALIAS_PREFIX.length));
  const provenance = item.metadata.provenance;
  const removingLegacySource = provenance?.sourceId === sourceId(name);
  return {
    ...item.metadata,
    tags:
      remainingSlots.length > 0
        ? item.metadata.tags
        : item.metadata.tags.filter((tag) => tag !== "dynamic-tool" && tag !== "tool-secret"),
    aliases,
    ...(removingLegacySource && remainingSlots.length > 0
      ? {
          provenance: {
            ...provenance,
            sourceId: sourceId(remainingSlots[0]),
            sourceName: remainingSlots[0],
          },
        }
      : {}),
  };
}

async function revokeIntegrationGrantIfUnused(
  service: VaultService,
  context: VaultAuthorizationContext,
  item: VaultStoredItem,
): Promise<void> {
  if (slotNames(item).length > 0) {
    return;
  }
  const grants = await service.listItemGrants(context, item.id);
  for (const grant of grants) {
    if (
      grant.principalType === "integration" &&
      grant.principalId === INTEGRATION_ID &&
      grant.actions.includes("use")
    ) {
      await service.revokeGrant(context, grant.id);
    }
  }
}

async function deleteOwnedSlotItem(
  service: VaultService,
  context: VaultAuthorizationContext,
  item: VaultStoredItem,
  name: string,
): Promise<void> {
  const ownedReferenceId = `dynamic-tool:${name}`;
  const references = await service.listItemReferences(context, item.id);
  const hasForeignReference = references.some(
    (reference) => reference.source !== "dynamic-tools" || reference.referenceId !== ownedReferenceId,
  );
  if (hasForeignReference) {
    await service.deleteItem(context, item.id);
    return;
  }
  await service.deleteItem(context, item.id, { force: true });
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
        grant.principalType === "integration" && grant.principalId === INTEGRATION_ID && grant.actions.includes("use"),
    )
  ) {
    return;
  }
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
    exposure?: VaultItemExposure;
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
    exposure: params.exposure ?? existing?.metadata.exposure ?? "secure-only",
    title: existing?.metadata.title ?? name,
    description: params.description ?? existing?.metadata.description,
    tags: [...new Set([...(existing?.metadata.tags ?? []), "dynamic-tool", "tool-secret"])],
    aliases: [...new Set([...(existing?.metadata.aliases ?? []), name, slotAlias(name)])],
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
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const entries = Object.entries(parsed.secrets ?? {});
  if (entries.length === 0) {
    return;
  }
  const service = await getVaultService();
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
      exposure: "legacy-exposed",
    });
    const value = await service.resolveForIntegration(
      integrationContext("verify dynamic-tool secret migration"),
      item.id,
    );
    const expected = Buffer.from(entry.value, "utf8");
    try {
      if (value.length !== expected.length || !timingSafeEqual(value, expected)) {
        throw new Error("dynamic-tool migration verification failed");
      }
    } finally {
      value.fill(0);
      expected.fill(0);
    }
  }
}

async function readyService(): Promise<VaultService> {
  if (!state.legacyMigration) {
    state.legacyMigration = (
      getVaultInstallationProfile({ stateDir: resolvePlayerOneStateDir() }).profile === "legacy-compatible"
        ? migrateLegacyStore()
        : Promise.resolve()
    ).catch((error) => {
      state.legacyMigration = null;
      throw error;
    });
  }
  await state.legacyMigration;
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
  return (await findSlotItems(service, operatorContext("check dynamic-tool secret"), normalized)).some(
    (item) => item.status === "active" && (item.expiresAt === undefined || item.expiresAt > Date.now()),
  );
}

/** List names and non-secret metadata only. */
export async function listSecretNames(): Promise<
  Array<{
    name: string;
    createdAt: string;
    lastUsedAt: string | null;
    description?: string;
  }>
> {
  const service = await readyService();
  const items = await service.listItems(operatorContext("list dynamic-tool secrets"));
  return items
    .filter((item) => item.status === "active")
    .flatMap((item) =>
      slotNames(item).map((name) => ({
        name,
        createdAt: new Date(item.createdAt).toISOString(),
        lastUsedAt: null,
        ...(item.metadata.description ? { description: item.metadata.description } : {}),
      })),
    )
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** Resolve only the names fixed in a dynamic-tool definition. */
export async function resolveSecrets(names: string[]): Promise<Record<string, string>> {
  const service = await readyService();
  const out: Record<string, string> = {};
  for (const rawName of names) {
    const name = validateName(rawName);
    const item = (await findSlotItems(service, operatorContext("locate a dynamic-tool secret"), name)).find(
      (candidate) => candidate.status === "active",
    );
    if (!item || item.status !== "active") {
      continue;
    }
    const value = await service.resolveForIntegration(integrationContext(`execute dynamic tool with ${name}`), item.id);
    try {
      out[name] = value.toString("utf8");
    } finally {
      value.fill(0);
    }
  }
  return out;
}

/**
 * Attach a dynamic-tool slot to an existing vault item without copying or
 * returning its material. The model supplies only the opaque native reference
 * produced by the isolated browser-to-gateway capture path.
 */
export async function setSecretFromVaultRef(params: {
  name: string;
  ref: unknown;
  createdBy: string;
  description?: string;
  projectId?: string;
}): Promise<void> {
  const name = validateName(params.name);
  const ref = parseVaultRef(params.ref);
  const service = await readyService();
  const context = operatorContext("attach a vault item to a dynamic-tool secret slot", params.projectId);
  const target = await service.getManagedItem(context, ref.id);
  if (target.status !== "active") {
    throw new Error("ref must reference an active vault item");
  }
  if (target.expiresAt !== undefined && target.expiresAt <= Date.now()) {
    throw new Error("ref has expired");
  }
  if (params.projectId && target.projectId && target.projectId !== params.projectId) {
    throw new Error("ref belongs to a different project");
  }

  const previous = await findSlotItems(service, context, name);
  const metadata = metadataWithSlot(target, name, params.description);
  const linked =
    JSON.stringify(metadata) === JSON.stringify(target.metadata)
      ? target
      : await service.updateItemMetadata(context, target.id, metadata);
  await ensureIntegrationGrant(service, context, linked.id);

  for (const item of previous) {
    if (item.id === linked.id) {
      continue;
    }
    const remainingSlots = slotNames(item).filter((slot) => slot !== name);
    if (
      item.metadata.provenance?.sourceType === SOURCE_TYPE &&
      item.metadata.provenance.sourceId === sourceId(name) &&
      remainingSlots.length === 0
    ) {
      await deleteOwnedSlotItem(service, context, item, name);
      continue;
    }
    const updated = await service.updateItemMetadata(context, item.id, metadataWithoutSlot(item, name));
    await revokeIntegrationGrantIfUnused(service, context, updated);
  }
}

export async function deleteSecret(name: string): Promise<boolean> {
  const normalized = validateName(name);
  const service = await readyService();
  const context = operatorContext("delete a dynamic-tool secret");
  const items = await findSlotItems(service, context, normalized);
  if (items.length === 0) {
    return false;
  }
  for (const item of items) {
    const remainingSlots = slotNames(item).filter((slot) => slot !== normalized);
    if (
      item.metadata.provenance?.sourceType === SOURCE_TYPE &&
      item.metadata.provenance.sourceId === sourceId(normalized) &&
      remainingSlots.length === 0
    ) {
      await deleteOwnedSlotItem(service, context, item, normalized);
      continue;
    }
    const updated = await service.updateItemMetadata(context, item.id, metadataWithoutSlot(item, normalized));
    await revokeIntegrationGrantIfUnused(service, context, updated);
  }
  return true;
}

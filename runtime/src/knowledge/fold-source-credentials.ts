import { timingSafeEqual } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { playerOneStatePath, resolvePlayerOneStateDir } from "../canon/paths.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVaultInstallationProfile } from "../vault/installation-profile.js";
import { getVaultService } from "../vault/runtime.js";
import type { VaultService } from "../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "../vault/types.js";
import {
  FoldSourcesError,
  optionalFoldSourceCredentialRef,
  parseFoldSourceCredentialRef,
} from "./fold-sources/types.js";

const SOURCE_TYPE = "fold-source";

/**
 * The legacy-import guard and the write serialiser, held on the process rather
 * than in module scope.
 *
 * Plugin code reaches this module through `player-one/plugin-sdk/player-one-fold`, which
 * the plugin loader evaluates in its own graph, while the runtime's own callers
 * import it directly. Two module scopes would mean two of each: the one-shot
 * legacy import would run twice, and the second run would fail unlinking a file
 * the first already removed; and the mutation queue would stop serialising --
 * two writers racing the vault for one source, with the surviving item decided
 * by scheduling. Neither failure announces itself.
 */
type FoldSourceCredentialState = {
  migrationPromise: Promise<void> | null;
  mutationQueue: Promise<void>;
};

const state = resolveGlobalSingleton<FoldSourceCredentialState>(
  Symbol.for("player-one.knowledge.fold-source-credentials.state"),
  () => ({ migrationPromise: null, mutationQueue: Promise.resolve() }),
);

export function resetFoldSourceCredentialStoreForTests(): void {
  state.migrationPromise = null;
  state.mutationQueue = Promise.resolve();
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

export function foldSourceIntegrationId(sourceId: string): string {
  return `fold-source:${sourceId}`;
}

function operatorContext(purpose: string, projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "fold-sources",
    projectId: projectId?.trim() || undefined,
    operator: true,
    consumer: "fold-sources",
    purpose,
  };
}

function integrationContext(sourceId: string, projectId?: string): VaultAuthorizationContext {
  const principalId = foldSourceIntegrationId(sourceId);
  return {
    principalType: "integration",
    principalId,
    projectId: projectId?.trim() || undefined,
    consumer: principalId,
    purpose: "authenticate a Fold source",
  };
}

async function withMutation<T>(operation: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = state.mutationQueue;
  state.mutationQueue = new Promise<void>((resolve) => {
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
): Promise<boolean> {
  const principalId = foldSourceIntegrationId(sourceId);
  const grants = await service.listItemGrants(context, itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "integration" &&
        grant.principalId === principalId &&
        grant.actions.length === 1 &&
        grant.actions[0] === "use" &&
        grant.expiresAt === undefined,
    )
  ) {
    return false;
  }
  await service.grantItem(context, {
    itemId,
    principalType: "integration",
    principalId,
    actions: ["use"],
  });
  return true;
}

async function saveLegacyCredential(
  service: VaultService,
  sourceId: string,
  apiKey: string,
  importedAt?: number,
): Promise<VaultStoredItem> {
  const id = validateSourceId(sourceId);
  const value = apiKey.trim();
  if (!value) {
    throw new Error("fold_source_api_key_required");
  }
  const context = operatorContext("store a Fold source credential");
  const existing = await service.findImportedItem(context, sourceIdentity(id));
  const metadata: VaultItemMetadata = {
    kind: "api-key",
    exposure: "legacy-exposed",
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
      consumers: [foldSourceIntegrationId(id)],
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
  const legacyPath = path.join(
    resolveCredentialLayout({ stateDir: resolvePlayerOneStateDir() }).stateCredentialsDir,
    "fold-sources.json",
  );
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
    ) {
      throw new Error("fold_source_credentials_invalid");
    }
    credentials = parsed.credentials as Record<string, string>; // secret-scan-ok
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const service = await getVaultService();
  for (const [sourceId, apiKey] of Object.entries(credentials)) {
    const item = await saveLegacyCredential(service, sourceId, apiKey, Date.now());
    const value = await service.resolveForIntegration(integrationContext(sourceId), item.id);
    const expected = Buffer.from(apiKey.trim(), "utf8");
    try {
      if (value.length !== expected.length || !timingSafeEqual(value, expected)) {
        throw new Error("fold_source_migration_verification_failed");
      }
    } finally {
      value.fill(0);
      expected.fill(0);
    }
  }
  if (getVaultInstallationProfile({ stateDir: playerOneStatePath() }).profile !== "legacy-compatible") {
    await unlink(legacyPath);
  }
}

async function readyService(): Promise<VaultService> {
  if (!state.migrationPromise) {
    state.migrationPromise = withMutation(migrateLegacyStore).catch((error) => {
      state.migrationPromise = null;
      throw error;
    });
  }
  await state.migrationPromise;
  return getVaultService();
}

export async function hasFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  return Boolean(await service.findImportedItem(operatorContext("check Fold source credential"), sourceIdentity(id)));
}

export async function listFoldSourceCredentialIds(sourceIds: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = sourceIds.map(validateSourceId);
  if (ids.length === 0) {
    return new Set();
  }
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
  const item = await service.findImportedItem(operatorContext("locate Fold source credential"), sourceIdentity(id));
  if (!item || item.status !== "active") {
    return null;
  }
  const value = await service.resolveForIntegration(integrationContext(id), item.id);
  try {
    return value.toString("utf8");
  } finally {
    value.fill(0);
  }
}

/** Legacy automatic endpoint-migration writer. Custom sources must link a native VaultRef. */
export async function setFoldSourceCredential(sourceId: string, apiKey: string): Promise<void> {
  const id = validateSourceId(sourceId);
  if (!id.startsWith("endpoint:")) {
    throw new Error("legacy_fold_credential_writer_restricted");
  }
  const service = await readyService();
  await withMutation(async () => {
    await saveLegacyCredential(service, id, apiKey);
  });
}

export type FoldSourceCredentialLinkResult = {
  ref: VaultRef;
  item: VaultStoredItem;
  grantCreated: boolean;
};

export async function linkFoldSourceCredential(
  sourceId: string,
  credentialRef: unknown,
  projectId?: string,
  serviceOverride?: VaultService,
): Promise<FoldSourceCredentialLinkResult> {
  const id = validateSourceId(sourceId);
  const ref = parseFoldSourceCredentialRef(credentialRef);
  const service = serviceOverride ?? (await readyService());
  const context = operatorContext("link a captured Fold source credential", projectId);
  const item = await service.getManagedItem(context, ref.id);
  if (item.status !== "active") {
    throw new FoldSourcesError("credential_ref_inactive", "credentialRef must reference an active vault item.");
  }
  if (item.expiresAt !== undefined) {
    throw new FoldSourcesError(
      "credential_ref_temporary",
      "credentialRef must reference a permanent captured item, not a temporary secret entry.",
    );
  }
  const expectedProjectId = projectId?.trim();
  if (expectedProjectId && item.projectId && item.projectId !== expectedProjectId) {
    throw new FoldSourcesError("credential_project_access_denied", "credentialRef belongs to a different project.");
  }
  if (item.metadata.kind !== "api-key" && item.metadata.kind !== "secret-text") {
    throw new FoldSourcesError(
      "credential_ref_kind_invalid",
      "credentialRef must reference an API key or captured secret item.",
    );
  }
  const grantCreated = await ensureGrant(service, context, item.id, id);
  return { ref, item, grantCreated };
}

/** The Vault item a credential reference names, read in the operator's context
 *  so a caller can check where it came from before anything is linked. */
export async function readFoldSourceCredentialItem(credentialRef: unknown): Promise<VaultStoredItem> {
  const ref = parseFoldSourceCredentialRef(credentialRef);
  const service = await readyService();
  return service.getManagedItem(operatorContext("check a captured Fold source credential"), ref.id);
}

export async function revokeFoldSourceCredentialGrant(
  sourceId: string,
  credentialRef: unknown,
  serviceOverride?: VaultService,
): Promise<boolean> {
  const id = validateSourceId(sourceId);
  const ref = parseFoldSourceCredentialRef(credentialRef);
  const service = serviceOverride ?? (await readyService());
  const context = operatorContext("unlink a captured Fold source credential");
  const principalId = foldSourceIntegrationId(id);
  const grants = await service.listItemGrants(context, ref.id);
  const matching = grants.filter((grant) => grant.principalType === "integration" && grant.principalId === principalId);
  await Promise.all(matching.map((grant) => service.revokeGrant(context, grant.id)));
  return matching.length > 0;
}

export async function withFoldSourceCredential<T>(
  sourceId: string,
  credentialRef: unknown,
  projectId: string | undefined,
  use: (credential: string) => T | Promise<T>,
): Promise<T> {
  const id = validateSourceId(sourceId);
  const ref = optionalFoldSourceCredentialRef(credentialRef);
  const service = await readyService();
  let itemId = ref?.id;
  if (!itemId) {
    const legacyItem = await service.findImportedItem(
      operatorContext("locate a legacy Fold source credential", projectId),
      sourceIdentity(id),
    );
    if (legacyItem?.status === "active") {
      itemId = legacyItem.id;
    }
  }
  if (!itemId) {
    return await use("");
  }

  const value = await service.resolveForIntegration(integrationContext(id, projectId), itemId);
  try {
    return await use(value.toString("utf8"));
  } finally {
    value.fill(0);
  }
}

export async function deleteFoldSourceCredential(sourceId: string): Promise<boolean> {
  const id = validateSourceId(sourceId);
  const service = await readyService();
  return withMutation(async () => {
    const context = operatorContext("delete Fold source credential");
    const item = await service.findImportedItem(context, sourceIdentity(id));
    if (!item) {
      return false;
    }
    await service.deleteItem(context, item.id);
    return true;
  });
}

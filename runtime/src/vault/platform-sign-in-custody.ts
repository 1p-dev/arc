import { existsSync } from "node:fs";
import path from "node:path";
import {
  bumpVaultManagedOidcClientSecretRevision,
  setVaultManagedOidcClientSecretId,
} from "../canon/platform-oidc-custody-state.js";
import { loadVaultKeyProviderFromEnvironment } from "./key-provider.js";
import {
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
  MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
} from "./managed-items.js";
import { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultGrant, VaultItemMetadata, VaultRef, VaultStoredItem } from "./types.js";

/**
 * Vault custody for Sign in with Player One:
 * 1. The instance's confidential OIDC client secret, reconciled into Vault at
 *    boot from `PLAYER_ONE_OIDC_CLIENT_SECRET` (when present) and cleared from
 *    the runtime environment once stored.
 * 2. Each active platform-backed browser session's refresh and ID tokens,
 *    stored as an encrypted per-session `oauth-bundle` item referenced by
 *    `VaultRef` from `devices/platform-sessions.json`.
 *
 * Both item kinds are platform-managed (`isPlatformManagedVaultItem`), so they
 * are excluded from backups, restore imports, fresh-instance checks, provider
 * account linking, and agent discovery/use surfaces.
 */

export const MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID =
  `${MANAGED_INFRASTRUCTURE_SOURCE_TYPE}:${MANAGED_OIDC_CLIENT_SECRET_ENV_NAME}` as const;

export const PLATFORM_OIDC_INTEGRATION_PRINCIPAL = "platform:player-one-oidc" as const;
export const PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL = "platform:player-one-sessions" as const;

const OIDC_ISSUER_ENV_NAME = "PLAYER_ONE_OIDC_ISSUER";
const OIDC_CLIENT_ID_ENV_NAME = "PLAYER_ONE_OIDC_CLIENT_ID";
const PLATFORM_SESSION_BUNDLE_VERSION = 1;

const oidcManagementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:gateway-boot",
  consumer: "platform-sign-in-custody",
  purpose: "manage Sign in with Player One client secret in Vault",
  operator: true,
};

const oidcIntegrationContext: VaultAuthorizationContext = {
  principalType: "integration",
  principalId: PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
  consumer: PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
  purpose: "authenticate as the instance's Player One OIDC client",
};

const sessionManagementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:platform-sessions",
  consumer: "platform-sign-in-sessions",
  purpose: "manage platform sign-in session tokens in Vault",
  operator: true,
};

const sessionIntegrationContext: VaultAuthorizationContext = {
  principalType: "integration",
  principalId: PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
  consumer: PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
  purpose: "read platform sign-in session tokens",
};

export type ManagedOidcClientSecretSyncResult =
  | { status: "not-configured" }
  | { status: "vault-held"; itemId: string }
  | { status: "synced"; itemId: string; created: boolean; rotated: boolean };

export type ManagedOidcClientSecretDependencies = {
  getVaultService?: typeof getVaultService;
  now?: () => number;
};

export type PlatformSessionTokenMaterial = {
  refreshToken: string | null;
  idToken: string;
};

type PlatformSessionVaultBundle = {
  version: typeof PLATFORM_SESSION_BUNDLE_VERSION;
  sessionDigest: string;
  refreshToken: string | null;
  idToken: string;
};

export type PlatformSessionVaultEntry = {
  digest: string;
  refreshToken: string | null;
  idToken: string;
};

export type PlatformSessionVaultOptions = {
  baseDir?: string;
  vaultService?: VaultService;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  now?: () => number;
};

export type ManagedOidcClientSecretLookup =
  | { status: "available"; secret: string }
  | { status: "missing" }
  | { status: "vault-unavailable"; error: unknown };

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function platformSessionVaultSourceId(digest: string): string {
  return `${PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE}:${digest}`;
}

function isExactIntegrationUseGrant(grant: VaultGrant, principalId: string): boolean {
  return (
    grant.principalType === "integration" &&
    grant.principalId === principalId &&
    grant.effect === "allow" &&
    grant.expiresAt === undefined &&
    grant.actions.length === 1 &&
    grant.actions[0] === "use"
  );
}

async function restrictToExactIntegration(
  service: VaultService,
  context: VaultAuthorizationContext,
  itemId: string,
  principalId: string,
): Promise<void> {
  let grants = await service.listItemGrants(context, itemId);
  let retained = grants.find((grant) => isExactIntegrationUseGrant(grant, principalId));
  if (!retained) {
    retained = await service.grantItem(context, {
      itemId,
      principalType: "integration",
      principalId,
      actions: ["use"],
    });
    grants = [...grants, retained];
  }
  for (const grant of grants) {
    if (grant.id !== retained.id) {
      await service.revokeGrant(context, grant.id);
    }
  }
}

export type ManagedOidcClientScope = {
  issuer?: string | null;
  clientId?: string | null;
};

function matchesOidcClientScope(metadata: VaultItemMetadata, expected?: ManagedOidcClientScope): boolean {
  if (!expected) {
    return true;
  }
  const storedIssuer = metadata.provenance?.boundEndpoint?.trim();
  const storedClientId = metadata.provenance?.accountHint?.trim();
  const expectedIssuer = expected.issuer?.trim();
  const expectedClientId = expected.clientId?.trim();
  if (storedIssuer && expectedIssuer && storedIssuer !== expectedIssuer) {
    return false;
  }
  if (storedClientId && expectedClientId && storedClientId !== expectedClientId) {
    return false;
  }
  return true;
}

function managedOidcClientSecretMetadata(
  previous: VaultItemMetadata | undefined,
  now: number,
  scope?: ManagedOidcClientScope,
): VaultItemMetadata {
  const boundEndpoint = scope?.issuer?.trim() || previous?.provenance?.boundEndpoint?.trim() || undefined;
  const accountHint = scope?.clientId?.trim() || previous?.provenance?.accountHint?.trim() || undefined;
  return {
    kind: "secret-text",
    exposure: "secure-only",
    title: "Sign in with Player One client secret",
    description: "The instance's confidential client secret for Sign in with Player One and platform instance tokens.",
    tags: ["managed", "infrastructure", "platform", "oidc"],
    aliases: [MANAGED_OIDC_CLIENT_SECRET_ENV_NAME, "Player One OIDC client secret"],
    provenance: {
      sourceType: MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
      sourceId: MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID,
      sourceName: MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
      ...(boundEndpoint ? { boundEndpoint } : {}),
      ...(accountHint ? { accountHint } : {}),
      consumers: [PLATFORM_OIDC_INTEGRATION_PRINCIPAL],
      importedAt: previous?.provenance?.importedAt ?? now,
    },
  };
}

function platformSessionMetadata(
  digest: string,
  previous: VaultItemMetadata | undefined,
  now: number,
): VaultItemMetadata {
  return {
    kind: "oauth-bundle",
    exposure: "secure-only",
    title: "Platform sign-in session tokens",
    description: "Encrypted platform sign-in refresh and ID tokens for one active browser session.",
    tags: ["managed", "infrastructure", "platform", "oidc", "session"],
    aliases: [],
    provenance: {
      sourceType: PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
      sourceId: platformSessionVaultSourceId(digest),
      consumers: [PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL],
      importedAt: previous?.provenance?.importedAt ?? now,
    },
  };
}

/**
 * Reconcile the OIDC client secret into the Vault at boot.
 *
 * When `PLAYER_ONE_OIDC_CLIENT_SECRET` is set in `env`, the secret is stored
 * or rotated in the Vault, granted only to the `platform:player-one-oidc`
 * integration principal, and deleted from `env` once persisted.
 *
 * When `PLAYER_ONE_OIDC_CLIENT_SECRET` is absent from `env` (for example on a
 * subsequent in-process restart or a Vault-only deployment), an existing active
 * Vault item is kept and its integration grant verified whenever `PLAYER_ONE_OIDC_ISSUER`
 * and `PLAYER_ONE_OIDC_CLIENT_ID` are set.
 */
export async function syncManagedOidcClientSecret(
  input: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; updateProcessState?: boolean } = {},
  dependencies: ManagedOidcClientSecretDependencies = {},
): Promise<ManagedOidcClientSecretSyncResult> {
  const env = input.env ?? process.env;
  const updateProcessState = input.updateProcessState ?? env === process.env;
  const resolveService = dependencies.getVaultService ?? getVaultService;
  const now = dependencies.now ?? Date.now;
  const envSecret = env[MANAGED_OIDC_CLIENT_SECRET_ENV_NAME]?.trim(); // secret-scan-ok: env lookup
  const scope = {
    issuer: env[OIDC_ISSUER_ENV_NAME]?.trim() || null,
    clientId: env[OIDC_CLIENT_ID_ENV_NAME]?.trim() || null,
  };

  if (!envSecret) {
    const hasIssuerAndClient = Boolean(scope.issuer && scope.clientId);
    if (!hasIssuerAndClient) {
      if (updateProcessState) {
        setVaultManagedOidcClientSecretId(null);
      }
      return { status: "not-configured" };
    }
    try {
      const service = await resolveService();
      const existing = await service.findImportedItem(oidcManagementContext, MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID);
      if (existing?.status !== "active" || !matchesOidcClientScope(existing.metadata, scope)) {
        if (updateProcessState) {
          setVaultManagedOidcClientSecretId(null);
        }
        return { status: "not-configured" };
      }
      if (existing.accessMode !== "operator-managed") {
        await service.setItemAccessMode(oidcManagementContext, existing.id, "operator-managed");
      }
      await restrictToExactIntegration(
        service,
        oidcManagementContext,
        existing.id,
        PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
      );
      if (updateProcessState) {
        setVaultManagedOidcClientSecretId(existing.id, scope);
      }
      return { status: "vault-held", itemId: existing.id };
    } catch (error) {
      if (updateProcessState) {
        setVaultManagedOidcClientSecretId(null);
      }
      throw error;
    }
  }

  let item: VaultStoredItem;
  let created = false;
  let rotated = false;
  try {
    const service = await resolveService();
    let existing = await service.findImportedItem(oidcManagementContext, MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID);
    if (existing?.status === "disabled") {
      existing = await service.setItemEnabled(oidcManagementContext, existing.id, true);
    }
    const reusable = existing?.status === "active" ? existing : undefined;
    const material = Buffer.from(envSecret, "utf8"); // secret-scan-ok: runtime credential ingested into vault
    try {
      const metadata = managedOidcClientSecretMetadata(reusable?.metadata, now(), scope);
      if (!reusable) {
        created = true;
        item = await service.createItem(oidcManagementContext, {
          metadata,
          material,
          accessMode: "operator-managed",
          initialAccess: "none",
        });
      } else {
        const materialMatches = (await service.findItemsWithMaterial(oidcManagementContext, material)).some(
          (candidate) => candidate.id === reusable.id,
        );
        if (!materialMatches) {
          rotated = true;
          item = await service.replaceItem(oidcManagementContext, reusable.id, { metadata, material });
        } else if (JSON.stringify(metadata) !== JSON.stringify(reusable.metadata)) {
          item = await service.updateItemMetadata(oidcManagementContext, reusable.id, metadata);
        } else {
          item = reusable;
        }
      }
    } finally {
      material.fill(0);
    }

    if (item.accessMode !== "operator-managed") {
      item = await service.setItemAccessMode(oidcManagementContext, item.id, "operator-managed");
    }
    await restrictToExactIntegration(service, oidcManagementContext, item.id, PLATFORM_OIDC_INTEGRATION_PRINCIPAL);
  } catch (error) {
    if (updateProcessState) {
      setVaultManagedOidcClientSecretId(null);
    }
    throw error;
  }
  delete env[MANAGED_OIDC_CLIENT_SECRET_ENV_NAME];
  if (updateProcessState) {
    setVaultManagedOidcClientSecretId(item.id, scope);
  }
  bumpVaultManagedOidcClientSecretRevision();

  return {
    status: "synced",
    itemId: item.id,
    created,
    rotated,
  };
}

/**
 * Inspect the Vault-managed OIDC client secret, distinguishing an absent item
 * from a locked or otherwise unavailable Vault so callers keep platform sign-in
 * fail-closed on Vault outages.
 */
export async function readManagedOidcClientSecretStatus(
  dependencies: { getVaultService?: typeof getVaultService } = {},
  expected?: ManagedOidcClientScope,
): Promise<ManagedOidcClientSecretLookup> {
  const resolveService = dependencies.getVaultService ?? getVaultService;
  let service: VaultService;
  try {
    service = await resolveService();
  } catch (error) {
    return { status: "vault-unavailable", error };
  }
  let existing: VaultStoredItem | undefined;
  try {
    existing = await service.findImportedItem(oidcManagementContext, MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID);
  } catch (error) {
    return { status: "vault-unavailable", error };
  }
  if (!existing || existing.status !== "active") {
    return { status: "missing" };
  }
  if (!matchesOidcClientScope(existing.metadata, expected)) {
    return { status: "missing" };
  }
  let material: Buffer;
  try {
    material = await service.resolveForIntegration(oidcIntegrationContext, existing.id);
  } catch (error) {
    if (error instanceof VaultAccessDeniedError && error.reason === "not_visible") {
      return { status: "missing" };
    }
    return { status: "vault-unavailable", error };
  }
  try {
    const value = material.toString("utf8").trim(); // secret-scan-ok: resolved runtime credential
    return value.length > 0 ? { status: "available", secret: value } : { status: "missing" };
  } finally {
    material.fill(0);
  }
}

/** Read the Vault-managed OIDC client secret under the `platform:player-one-oidc` integration principal. */
export async function readManagedOidcClientSecret(
  dependencies: { getVaultService?: typeof getVaultService } = {},
  expected?: ManagedOidcClientScope,
): Promise<string | null> {
  const result = await readManagedOidcClientSecretStatus(dependencies, expected);
  if (result.status === "vault-unavailable") {
    throw result.error;
  }
  return result.status === "available" ? result.secret : null;
}

/** Check whether an active managed OIDC client secret item exists in the Vault. */
export async function hasManagedOidcClientSecretInVault(
  dependencies: { getVaultService?: typeof getVaultService } = {},
): Promise<boolean> {
  try {
    const resolveService = dependencies.getVaultService ?? getVaultService;
    const service = await resolveService();
    const existing = await service.findImportedItem(oidcManagementContext, MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID);
    return existing?.status === "active";
  } catch {
    return false;
  }
}

/**
 * Run a Vault operation against the process singleton (when `baseDir` is
 * omitted) or a short-lived store rooted at `baseDir` (for isolated tests).
 */
async function withPlatformSessionVaultService<T>(
  options: PlatformSessionVaultOptions | undefined,
  operation: (service: VaultService) => Promise<T>,
): Promise<T> {
  if (options?.vaultService) {
    return await operation(options.vaultService);
  }
  if (!options?.baseDir) {
    return await operation(await getVaultService());
  }
  const dbPath = path.join(options.baseDir, "vault.db");
  const keyProvider = loadVaultKeyProviderFromEnvironment(options.env ?? process.env, {
    stateDir: options.baseDir,
    vaultDbPath: dbPath,
  });
  const store = new VaultStore({ dbPath, keyProvider });
  try {
    const service = new VaultService({ store });
    await service.initialize();
    return await operation(service);
  } finally {
    store.close();
  }
}

function serializePlatformSessionBundle(entry: PlatformSessionVaultEntry): Buffer {
  const bundle: PlatformSessionVaultBundle = {
    version: PLATFORM_SESSION_BUNDLE_VERSION,
    sessionDigest: entry.digest,
    refreshToken: entry.refreshToken, // secret-scan-ok: encrypted before storage in vault
    idToken: entry.idToken, // secret-scan-ok: encrypted before storage in vault
  };
  return Buffer.from(JSON.stringify(bundle), "utf8");
}

function parsePlatformSessionBundle(material: Uint8Array, expectedDigest: string): PlatformSessionTokenMaterial | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(material).toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const bundle = parsed as Partial<PlatformSessionVaultBundle>;
  if (bundle.version !== PLATFORM_SESSION_BUNDLE_VERSION || bundle.sessionDigest !== expectedDigest) {
    return null;
  }
  const idToken = nonEmptyString(bundle.idToken); // secret-scan-ok: validates stored field
  if (!idToken) {
    return null;
  }
  const refreshToken = nonEmptyString(bundle.refreshToken); // secret-scan-ok: validates stored field
  return {
    refreshToken, // secret-scan-ok: resolved platform credential
    idToken, // secret-scan-ok: resolved platform credential
  };
}

/**
 * Read every referenced platform session's token bundle from the Vault in one
 * store session. Entries whose Vault item is missing, unreadable, or bound to a
 * different session digest are omitted so the caller fails closed on them.
 */
export async function readPlatformSessionTokensBatchFromVault(
  entries: ReadonlyArray<{ digest: string; ref: VaultRef }>,
  options?: PlatformSessionVaultOptions,
): Promise<Record<string, PlatformSessionTokenMaterial>> {
  if (entries.length === 0) {
    return {};
  }
  return await withPlatformSessionVaultService(options, async (service) => {
    const resolved: Record<string, PlatformSessionTokenMaterial> = {};
    for (const entry of entries) {
      if (entry.ref.source !== "vault" || entry.ref.provider !== "player-one" || !entry.ref.id.trim()) {
        continue;
      }
      let material: Buffer;
      try {
        material = await service.resolveForIntegration(sessionIntegrationContext, entry.ref.id);
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) {
          continue;
        }
        throw error;
      }
      try {
        const tokens = parsePlatformSessionBundle(material, entry.digest); // secret-scan-ok: resolved platform credentials
        if (tokens) {
          resolved[entry.digest] = tokens;
        }
      } finally {
        material.fill(0);
      }
    }
    return resolved;
  });
}

/**
 * Upsert one Vault item per live platform session, then invoke `persistFile`
 * with the resulting `digest -> VaultRef` map, and finally delete any Vault
 * items belonging to sessions that are no longer live.
 *
 * Ordering guarantees crash safety: Vault items exist before the session index
 * file points to them, and obsolete Vault items are deleted only after the
 * index file has been replaced.
 */
export async function syncPlatformSessionTokensWithVault(
  entries: readonly PlatformSessionVaultEntry[],
  persistFile: (refs: Record<string, VaultRef>) => Promise<void>,
  options?: PlatformSessionVaultOptions,
): Promise<void> {
  if (entries.length === 0) {
    // When no live platform sessions remain, replace the index file first so
    // any expired legacy plaintext records are cleared immediately even if
    // Vault is locked; obsolete Vault items are pruned below when available.
    await persistFile({});
    if (!options?.vaultService && options?.baseDir) {
      const dbPath = path.join(options.baseDir, "vault.db");
      if (!existsSync(dbPath)) {
        return;
      }
    }
    await withPlatformSessionVaultService(options, async (service) => {
      const existingItems = (await service.listItems(sessionManagementContext)).filter(
        (item) => item.metadata.provenance?.sourceType === PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
      );
      for (const existing of existingItems) {
        await service.deleteItem(sessionManagementContext, existing.id, { force: true });
      }
    });
    return;
  }
  const now = options?.now ?? Date.now;
  await withPlatformSessionVaultService(options, async (service) => {
    const existingItems = (await service.listItems(sessionManagementContext)).filter(
      (item) => item.metadata.provenance?.sourceType === PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
    );
    const bySourceId = new Map<string, VaultStoredItem>();
    for (const item of existingItems) {
      const sourceId = item.metadata.provenance?.sourceId?.trim();
      if (sourceId && !bySourceId.has(sourceId)) {
        bySourceId.set(sourceId, item);
      }
    }

    const refs: Record<string, VaultRef> = {};
    const liveItemIds = new Set<string>();

    for (const entry of entries) {
      const sourceId = platformSessionVaultSourceId(entry.digest);
      let existing = bySourceId.get(sourceId);
      if (existing?.status === "disabled") {
        existing = await service.setItemEnabled(sessionManagementContext, existing.id, true);
      }
      const reusable = existing?.status === "active" ? existing : undefined;
      const material = serializePlatformSessionBundle(entry);
      let item: VaultStoredItem;
      try {
        const materialMatches = Boolean(
          reusable &&
          (await service.findItemsWithMaterial(sessionManagementContext, material)).some(
            (candidate) => candidate.id === reusable.id,
          ),
        );
        const metadata = platformSessionMetadata(entry.digest, reusable?.metadata, now());
        if (!reusable) {
          item = await service.createItem(sessionManagementContext, {
            metadata,
            material,
            accessMode: "operator-managed",
            initialAccess: "none",
          });
        } else if (!materialMatches) {
          item = await service.replaceItem(sessionManagementContext, reusable.id, { metadata, material });
        } else if (JSON.stringify(metadata) !== JSON.stringify(reusable.metadata)) {
          item = await service.updateItemMetadata(sessionManagementContext, reusable.id, metadata);
        } else {
          item = reusable;
        }
      } finally {
        material.fill(0);
      }

      if (item.accessMode !== "operator-managed") {
        item = await service.setItemAccessMode(sessionManagementContext, item.id, "operator-managed");
      }
      await restrictToExactIntegration(
        service,
        sessionManagementContext,
        item.id,
        PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
      );
      refs[entry.digest] = { source: "vault", provider: "player-one", id: item.id };
      liveItemIds.add(item.id);
    }

    await persistFile(refs);

    for (const existing of existingItems) {
      if (!liveItemIds.has(existing.id)) {
        await service.deleteItem(sessionManagementContext, existing.id, { force: true });
      }
    }
  });
}

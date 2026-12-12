import {
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  type AuthProfileCredential,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import { updateAuthProfileStoreWithLock } from "../agents/auth-profiles/store.js";
import {
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  resolvePlayerOneVoiceProxyConfig,
} from "../canon/player-one-voice.js";
import {
  LEGACY_MANAGED_GROQ_PROFILE_ID,
  MANAGED_GROQ_ENV_NAME,
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
} from "./managed-items.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import type { VaultAuthorizationContext, VaultGrant, VaultItemMetadata, VaultStoredItem } from "./types.js";

export { LEGACY_MANAGED_GROQ_PROFILE_ID, MANAGED_GROQ_ENV_NAME };
export const MANAGED_GROQ_SOURCE_ID = `managed-infrastructure-env:${MANAGED_GROQ_ENV_NAME}`;
/**
 * The profile the platform key is linked as: Player One Voice's, never a `groq`
 * account (canon/player-one-voice.ts). It used to be `groq:easy-infrastructure`
 * (`LEGACY_MANAGED_GROQ_PROFILE_ID`), where Groq chat could reach it. That id
 * is stored data and keeps its spelling: the boot clean-up finds an old store's
 * row by it (operator ruling 45).
 */
export const MANAGED_GROQ_PROFILE_ID = PLAYER_ONE_VOICE_PROFILE_ID;
export const MANAGED_GROQ_PROFILE_MARKER = "managed-infrastructure-groq-v1";

const LEGACY_GROQ_PROCESS_SOURCE_ID = `process-env:${MANAGED_GROQ_ENV_NAME}`;
const LEGACY_GROQ_CONFIG_SOURCE_ID = `config-env:${MANAGED_GROQ_ENV_NAME}`;
const LEGACY_GROQ_SOURCE_IDS = [LEGACY_GROQ_PROCESS_SOURCE_ID, LEGACY_GROQ_CONFIG_SOURCE_ID] as const;
/** The vault integration the key is granted to: the profile's provider (`secrets/vault-resolution.ts`). */
const PLAYER_ONE_VOICE_INTEGRATION = `provider:${PLAYER_ONE_VOICE_PROVIDER_ID}`;

const managementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:gateway-boot",
  consumer: "managed-infrastructure-credentials",
  purpose: "synchronize infrastructure-managed credentials",
  operator: true,
};

export type ManagedGroqCredentialSyncResult =
  | { status: "not-configured" }
  | { status: "proxy-configured"; removedProfileIds: string[]; removedVaultItemIds: string[] }
  | {
      status: "synced";
      itemId: string;
      profileIds: string[];
      /** The `groq` profiles an earlier boot linked the key as, removed by this one. */
      removedLegacyProfileIds: string[];
      created: boolean;
      rotated: boolean;
      adoptedLegacy: boolean;
    };

export interface ManagedGroqCredentialSyncDependencies {
  getVaultService: typeof getVaultService;
  loadAuthProfileStore: typeof loadAuthProfileStore;
  upsertAuthProfileWithLock: typeof upsertAuthProfileWithLock;
  /** Remove the given profiles and every reference to them (order, last-good, usage). */
  removeAuthProfilesWithLock: (profileIds: readonly string[]) => Promise<boolean>;
  now: () => number;
}

/** Drop profiles in one locked update, with their order, last-good and usage entries. */
export async function removeAuthProfilesWithLock(profileIds: readonly string[]): Promise<boolean> {
  const doomed = new Set(profileIds);
  const updated = await updateAuthProfileStoreWithLock({
    updater: (store) => {
      let changed = false;
      for (const profileId of doomed) {
        if (store.profiles[profileId]) {
          delete store.profiles[profileId];
          changed = true;
        }
        if (store.usageStats && profileId in store.usageStats) {
          delete store.usageStats[profileId];
          changed = true;
        }
      }
      for (const [provider, order] of Object.entries(store.order ?? {})) {
        const kept = order.filter((profileId) => !doomed.has(profileId));
        if (kept.length !== order.length) {
          changed = true;
          if (kept.length > 0) {
            store.order![provider] = kept;
          } else {
            delete store.order![provider];
          }
        }
      }
      for (const [provider, profileId] of Object.entries(store.lastGood ?? {})) {
        if (doomed.has(profileId)) {
          delete store.lastGood![provider];
          changed = true;
        }
      }
      return changed;
    },
  });
  return Boolean(updated);
}

const defaultDependencies: ManagedGroqCredentialSyncDependencies = {
  getVaultService,
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  removeAuthProfilesWithLock,
  now: Date.now,
};

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function managedGroqMetadata(previous: VaultItemMetadata | undefined, now: number): VaultItemMetadata {
  return {
    kind: "api-key",
    exposure: "secure-only",
    title: "Player One Provider voice key",
    description:
      "The platform's Groq credential for Player One Provider, which only transcribes voice. The gateway reconciles it from GROQ_API_KEY at boot.",
    tags: ["managed", "infrastructure", "provider", "groq", "voice", "speech-to-text"],
    aliases: unique([
      MANAGED_GROQ_ENV_NAME,
      "Groq voice",
      "Groq transcription",
      "Groq speech-to-text",
      MANAGED_GROQ_PROFILE_ID,
    ]),
    provenance: {
      sourceType: MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
      sourceId: MANAGED_GROQ_SOURCE_ID,
      sourceName: MANAGED_GROQ_ENV_NAME,
      provider: "groq",
      consumers: [PLAYER_ONE_VOICE_INTEGRATION],
      importedAt: previous?.provenance?.importedAt ?? now,
    },
  };
}

function protectedLegacyGroqMetadata(item: VaultStoredItem): VaultItemMetadata {
  return {
    ...item.metadata,
    exposure: "secure-only",
    title: "Protected legacy Groq infrastructure key",
    description:
      "Retained encrypted compatibility copy of the infrastructure-managed GROQ_API_KEY. It is unavailable to agents.",
    tags: unique([...item.metadata.tags, "managed", "infrastructure", "groq"]),
    aliases: unique([...item.metadata.aliases, MANAGED_GROQ_ENV_NAME]),
    provenance: {
      ...item.metadata.provenance,
      sourceType: item.metadata.provenance?.sourceType ?? "process-env",
      sourceId: item.metadata.provenance?.sourceId ?? LEGACY_GROQ_PROCESS_SOURCE_ID,
      sourceName: MANAGED_GROQ_ENV_NAME,
      provider: "groq",
      consumers: [PLAYER_ONE_VOICE_INTEGRATION],
    },
  };
}

function isExactPlayerOneVoiceIntegrationGrant(grant: VaultGrant): boolean {
  return (
    grant.principalType === "integration" &&
    grant.principalId === PLAYER_ONE_VOICE_INTEGRATION &&
    grant.effect === "allow" &&
    grant.expiresAt === undefined &&
    grant.actions.length === 1 &&
    grant.actions[0] === "use"
  );
}

async function restrictToPlayerOneVoiceIntegration(service: VaultService, itemId: string): Promise<void> {
  let grants = await service.listItemGrants(managementContext, itemId);
  let retained = grants.find(isExactPlayerOneVoiceIntegrationGrant);
  if (!retained) {
    retained = await service.grantItem(managementContext, {
      itemId,
      principalType: "integration",
      principalId: PLAYER_ONE_VOICE_INTEGRATION,
      actions: ["use"],
    });
    grants = [...grants, retained];
  }
  for (const grant of grants) {
    if (grant.id !== retained.id) {
      await service.revokeGrant(managementContext, grant.id);
    }
  }
}

function profileReferencesItem(credential: AuthProfileCredential, itemIds: Set<string>): boolean {
  // secret-scan-ok
  return (
    credential.type === "api_key" &&
    credential.keyRef?.source === "vault" &&
    credential.keyRef.provider === "player-one" &&
    itemIds.has(credential.keyRef.id)
  );
}

/**
 * The `groq` accounts an earlier boot linked the platform key as (the old
 * `groq:easy-infrastructure`, or a legacy import's `groq:<env>` profile). They
 * are removed: the key is Player One Voice's now, and a `groq` account holding it
 * is what let Groq chat run on it.
 */
function legacyGroqProfileIds(store: AuthProfileStore, itemIds: Set<string>): string[] {
  return Object.entries(store.profiles)
    .filter(([profileId, credential]) => {
      if (credential.type !== "api_key" || credential.provider.trim().toLowerCase() !== "groq") {
        return false;
      }
      return (
        profileId === LEGACY_MANAGED_GROQ_PROFILE_ID ||
        profileReferencesItem(credential, itemIds) ||
        credential.metadata?.vaultMigrationSource === MANAGED_GROQ_SOURCE_ID ||
        credential.metadata?.vaultMigrationSource === LEGACY_GROQ_PROCESS_SOURCE_ID ||
        credential.metadata?.legacyEnvironmentName === MANAGED_GROQ_ENV_NAME
      );
    })
    .map(([profileId]) => profileId);
}

function managedProfileCredential(existing: AuthProfileCredential | undefined, itemId: string): AuthProfileCredential {
  return {
    type: "api_key",
    provider: PLAYER_ONE_VOICE_PROVIDER_ID,
    keyRef: { source: "vault", provider: "player-one", id: itemId },
    ...(existing && "email" in existing && existing.email ? { email: existing.email } : {}),
    metadata: {
      ...existing?.metadata,
      vaultCutover: "player-one-vault-v1",
      vaultCutoverMode: "secure",
      vaultMigrationSource: MANAGED_GROQ_SOURCE_ID,
      vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
      legacyEnvironmentName: MANAGED_GROQ_ENV_NAME,
    },
  };
}

function staleManagedGroqProfileIds(store: AuthProfileStore): string[] {
  const stale = new Set(legacyGroqProfileIds(store, new Set()));
  const managedProfile = store.profiles[MANAGED_GROQ_PROFILE_ID];
  if (managedProfile && isManagedInfrastructureCredential(managedProfile)) {
    stale.add(MANAGED_GROQ_PROFILE_ID);
  }
  return [...stale];
}

/**
 * Synchronize the shared runtime Groq key into a native vault item on every
 * installation. The process environment remains the infrastructure-owned
 * rotation source, but agents receive neither the variable nor a vault grant.
 *
 * When `PLAYER_ONE_VOICE_BASE_URL` is set, Player One Voice authenticates to
 * the platform's model proxy with the instance's own `models`-audience token
 * and needs no `GROQ_API_KEY`: sync is skipped, and any stale managed Groq
 * profiles and vault items from an earlier release are removed.
 */
export async function syncManagedGroqCredential(
  input: { env?: NodeJS.ProcessEnv | Record<string, string | undefined> } = {},
  dependencies: ManagedGroqCredentialSyncDependencies = defaultDependencies,
): Promise<ManagedGroqCredentialSyncResult> {
  const env = input.env ?? process.env;
  if (resolvePlayerOneVoiceProxyConfig(env).configured) {
    const authStore = dependencies.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const removedProfileIds = staleManagedGroqProfileIds(authStore);
    if (removedProfileIds.length > 0 && !(await dependencies.removeAuthProfilesWithLock(removedProfileIds))) {
      throw new Error(`Unable to remove the platform key's old Groq profiles (${removedProfileIds.join(", ")})`);
    }
    const service = await dependencies.getVaultService();
    const managedItems = await Promise.all(
      [MANAGED_GROQ_SOURCE_ID, ...LEGACY_GROQ_SOURCE_IDS].map((sourceId) =>
        service.findImportedItem(managementContext, sourceId),
      ),
    );
    const removedVaultItemIds: string[] = [];
    const seen = new Set<string>();
    for (const candidate of managedItems) {
      if (!candidate || seen.has(candidate.id)) {
        continue;
      }
      seen.add(candidate.id);
      await service.deleteItem(managementContext, candidate.id, { force: true });
      removedVaultItemIds.push(candidate.id);
    }
    return { status: "proxy-configured", removedProfileIds, removedVaultItemIds };
  }

  const value = env[MANAGED_GROQ_ENV_NAME]?.trim(); // secret-scan-ok
  if (!value) {
    return { status: "not-configured" };
  }

  const service = await dependencies.getVaultService();
  let managed = await service.findImportedItem(managementContext, MANAGED_GROQ_SOURCE_ID);
  const legacyItems = await Promise.all(
    LEGACY_GROQ_SOURCE_IDS.map((sourceId) => service.findImportedItem(managementContext, sourceId)),
  );
  if (managed?.status === "disabled") {
    managed = await service.setItemEnabled(managementContext, managed.id, true);
  }
  const reusableManaged = managed?.status === "active" ? managed : undefined;
  const reusableLegacyItems = legacyItems.filter((item): item is VaultStoredItem => item?.status === "active");
  const target = reusableManaged ?? reusableLegacyItems[0];
  const material = Buffer.from(value, "utf8"); // secret-scan-ok
  let item: VaultStoredItem;
  let materialMatches = false;
  try {
    materialMatches = Boolean(
      target &&
      (await service.findItemsWithMaterial(managementContext, material)).some(
        (candidate) => candidate.id === target.id,
      ),
    );
    const metadata = managedGroqMetadata(target?.metadata, dependencies.now());
    if (!target) {
      item = await service.createItem(managementContext, {
        metadata,
        material,
        accessMode: "operator-managed",
        initialAccess: "none",
      });
    } else if (!materialMatches) {
      item = await service.replaceItem(managementContext, target.id, { metadata, material });
    } else if (JSON.stringify(metadata) !== JSON.stringify(target.metadata)) {
      item = await service.updateItemMetadata(managementContext, target.id, metadata);
    } else {
      item = target;
    }
  } finally {
    material.fill(0);
  }

  if (item.accessMode !== "operator-managed") {
    item = await service.setItemAccessMode(managementContext, item.id, "operator-managed");
  }
  await restrictToPlayerOneVoiceIntegration(service, item.id);

  const authStore = dependencies.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const relatedItemIds = new Set([item.id, ...reusableLegacyItems.map((legacyItem) => legacyItem.id)]);
  const legacyProfileIds = legacyGroqProfileIds(authStore, relatedItemIds);
  const rotated = target !== undefined && !materialMatches;
  const profileId = MANAGED_GROQ_PROFILE_ID;
  const existing = authStore.profiles[profileId];
  const credential = managedProfileCredential(existing, item.id); // secret-scan-ok
  if (rotated || JSON.stringify(credential) !== JSON.stringify(existing)) {
    const updated = await dependencies.upsertAuthProfileWithLock({
      profileId,
      credential,
    });
    if (!updated) {
      throw new Error(`Unable to link the Player One Provider voice profile ${profileId}`);
    }
  }
  if (legacyProfileIds.length > 0 && !(await dependencies.removeAuthProfilesWithLock(legacyProfileIds))) {
    throw new Error(`Unable to remove the platform key's old Groq profiles (${legacyProfileIds.join(", ")})`);
  }
  const profileIds = [profileId];

  for (const reusableLegacy of reusableLegacyItems) {
    if (reusableLegacy.id === item.id) {
      continue;
    }
    const metadata = protectedLegacyGroqMetadata(reusableLegacy);
    if (JSON.stringify(metadata) !== JSON.stringify(reusableLegacy.metadata)) {
      await service.updateItemMetadata(managementContext, reusableLegacy.id, metadata);
    }
    if (reusableLegacy.accessMode !== "operator-managed") {
      await service.setItemAccessMode(managementContext, reusableLegacy.id, "operator-managed");
    }
    await restrictToPlayerOneVoiceIntegration(service, reusableLegacy.id);
  }

  return {
    status: "synced",
    itemId: item.id,
    profileIds,
    removedLegacyProfileIds: legacyProfileIds,
    created: target === undefined,
    rotated,
    adoptedLegacy: reusableManaged === undefined && reusableLegacyItems.length > 0,
  };
}

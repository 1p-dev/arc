import {
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  type AuthProfileCredential,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import type {
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemMetadata,
  VaultStoredItem,
} from "./types.js";

export const MANAGED_GROQ_ENV_NAME = "GROQ_API_KEY";
export const MANAGED_GROQ_SOURCE_ID = `managed-infrastructure-env:${MANAGED_GROQ_ENV_NAME}`;
export const MANAGED_GROQ_PROFILE_ID = "groq:easy-infrastructure";
export const MANAGED_GROQ_PROFILE_MARKER = "managed-infrastructure-groq-v1";

const LEGACY_GROQ_PROCESS_SOURCE_ID = `process-env:${MANAGED_GROQ_ENV_NAME}`;
const LEGACY_GROQ_CONFIG_SOURCE_ID = `config-env:${MANAGED_GROQ_ENV_NAME}`;
const LEGACY_GROQ_SOURCE_IDS = [
  LEGACY_GROQ_PROCESS_SOURCE_ID,
  LEGACY_GROQ_CONFIG_SOURCE_ID,
] as const;
const GROQ_INTEGRATION = "provider:groq";

const managementContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:gateway-boot",
  consumer: "managed-infrastructure-credentials",
  purpose: "synchronize infrastructure-managed credentials",
  operator: true,
};

export type ManagedGroqCredentialSyncResult =
  | { status: "not-configured" }
  | {
      status: "synced";
      itemId: string;
      profileIds: string[];
      created: boolean;
      rotated: boolean;
      adoptedLegacy: boolean;
    };

export interface ManagedGroqCredentialSyncDependencies {
  getVaultService: typeof getVaultService;
  loadAuthProfileStore: typeof loadAuthProfileStore;
  upsertAuthProfileWithLock: typeof upsertAuthProfileWithLock;
  now: () => number;
}

const defaultDependencies: ManagedGroqCredentialSyncDependencies = {
  getVaultService,
  loadAuthProfileStore,
  upsertAuthProfileWithLock,
  now: Date.now,
};

function unique(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  ];
}

function managedGroqMetadata(
  previous: VaultItemMetadata | undefined,
  now: number,
): VaultItemMetadata {
  return {
    kind: "api-key",
    exposure: "secure-only",
    title: "Easy managed Groq voice key",
    description:
      "Infrastructure-managed Groq credential for Easy voice and speech-to-text services. The gateway reconciles it from GROQ_API_KEY at boot.",
    tags: ["managed", "infrastructure", "provider", "groq", "voice", "speech-to-text"],
    aliases: unique([
      MANAGED_GROQ_ENV_NAME,
      "Groq voice",
      "Groq transcription",
      "Groq speech-to-text",
      MANAGED_GROQ_PROFILE_ID,
    ]),
    provenance: {
      sourceType: "managed-infrastructure-env",
      sourceId: MANAGED_GROQ_SOURCE_ID,
      sourceName: MANAGED_GROQ_ENV_NAME,
      provider: "groq",
      consumers: [GROQ_INTEGRATION],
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
      consumers: [GROQ_INTEGRATION],
    },
  };
}

function isExactGroqIntegrationGrant(grant: VaultGrant): boolean {
  return (
    grant.principalType === "integration" &&
    grant.principalId === GROQ_INTEGRATION &&
    grant.effect === "allow" &&
    grant.expiresAt === undefined &&
    grant.actions.length === 1 &&
    grant.actions[0] === "use"
  );
}

async function restrictToGroqIntegration(service: VaultService, itemId: string): Promise<void> {
  let grants = await service.listItemGrants(managementContext, itemId);
  let retained = grants.find(isExactGroqIntegrationGrant);
  if (!retained) {
    retained = await service.grantItem(managementContext, {
      itemId,
      principalType: "integration",
      principalId: GROQ_INTEGRATION,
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

function profileReferencesItem(credential: AuthProfileCredential, itemIds: Set<string>): boolean { // secret-scan-ok
  return (
    credential.type === "api_key" &&
    credential.keyRef?.source === "vault" &&
    credential.keyRef.provider === "easy" &&
    itemIds.has(credential.keyRef.id)
  );
}

function managedProfileIds(store: AuthProfileStore, itemIds: Set<string>): string[] {
  const ids = Object.entries(store.profiles)
    .filter(([profileId, credential]) => {
      if (credential.type !== "api_key" || credential.provider.trim().toLowerCase() !== "groq") {
        return false;
      }
      return (
        profileId === MANAGED_GROQ_PROFILE_ID ||
        profileReferencesItem(credential, itemIds) ||
        credential.metadata?.vaultMigrationSource === MANAGED_GROQ_SOURCE_ID ||
        credential.metadata?.vaultMigrationSource === LEGACY_GROQ_PROCESS_SOURCE_ID ||
        credential.metadata?.legacyEnvironmentName === MANAGED_GROQ_ENV_NAME
      );
    })
    .map(([profileId]) => profileId);
  return ids.length > 0 ? ids : [MANAGED_GROQ_PROFILE_ID];
}

function managedProfileCredential(
  existing: AuthProfileCredential | undefined,
  itemId: string,
): AuthProfileCredential {
  return {
    type: "api_key",
    provider: "groq",
    keyRef: { source: "vault", provider: "easy", id: itemId },
    ...(existing && "email" in existing && existing.email ? { email: existing.email } : {}),
    metadata: {
      ...existing?.metadata,
      vaultCutover: "easy-vault-v1",
      vaultCutoverMode: "secure",
      vaultMigrationSource: MANAGED_GROQ_SOURCE_ID,
      vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
      legacyEnvironmentName: MANAGED_GROQ_ENV_NAME,
    },
  };
}

/**
 * Synchronize the shared gateway Groq key into a native vault item on every
 * installation. The process environment remains the infrastructure-owned
 * rotation source, but agents receive neither the variable nor a vault grant.
 */
export async function syncManagedGroqCredential(
  input: { env?: NodeJS.ProcessEnv | Record<string, string | undefined> } = {},
  dependencies: ManagedGroqCredentialSyncDependencies = defaultDependencies,
): Promise<ManagedGroqCredentialSyncResult> {
  const value = (input.env ?? process.env)[MANAGED_GROQ_ENV_NAME]?.trim(); // secret-scan-ok
  if (!value) return { status: "not-configured" };

  const service = await dependencies.getVaultService();
  let managed = await service.findImportedItem(managementContext, MANAGED_GROQ_SOURCE_ID);
  const legacyItems = await Promise.all(
    LEGACY_GROQ_SOURCE_IDS.map((sourceId) => service.findImportedItem(managementContext, sourceId)),
  );
  if (managed?.status === "disabled") {
    managed = await service.setItemEnabled(managementContext, managed.id, true);
  }
  const reusableManaged = managed?.status === "active" ? managed : undefined;
  const reusableLegacyItems = legacyItems.filter(
    (item): item is VaultStoredItem => item?.status === "active",
  );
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
  await restrictToGroqIntegration(service, item.id);

  const authStore = dependencies.loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const relatedItemIds = new Set([
    item.id,
    ...reusableLegacyItems.map((legacyItem) => legacyItem.id),
  ]);
  const profileIds = managedProfileIds(authStore, relatedItemIds);
  const rotated = target !== undefined && !materialMatches;
  for (const profileId of profileIds) {
    const credential = managedProfileCredential(authStore.profiles[profileId], item.id); // secret-scan-ok
    if (!rotated && JSON.stringify(credential) === JSON.stringify(authStore.profiles[profileId])) {
      continue;
    }
    const updated = await dependencies.upsertAuthProfileWithLock({
      profileId,
      credential,
    });
    if (!updated) {
      throw new Error(`Unable to link managed Groq credential profile ${profileId}`);
    }
  }

  for (const reusableLegacy of reusableLegacyItems) {
    if (reusableLegacy.id === item.id) continue;
    const metadata = protectedLegacyGroqMetadata(reusableLegacy);
    if (JSON.stringify(metadata) !== JSON.stringify(reusableLegacy.metadata)) {
      await service.updateItemMetadata(managementContext, reusableLegacy.id, metadata);
    }
    if (reusableLegacy.accessMode !== "operator-managed") {
      await service.setItemAccessMode(managementContext, reusableLegacy.id, "operator-managed");
    }
    await restrictToGroqIntegration(service, reusableLegacy.id);
  }

  return {
    status: "synced",
    itemId: item.id,
    profileIds,
    created: target === undefined,
    rotated,
    adoptedLegacy: reusableManaged === undefined && reusableLegacyItems.length > 0,
  };
}

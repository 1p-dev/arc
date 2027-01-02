import { findProvidersByRouterManagementKey } from "../agents/providers/store.js";
import { dynamicToolSecretSlotOf } from "../agents/tools/dynamic/secret-slot-alias.js";
import { getVaultManagedOidcClientSecretId } from "../canon/platform-oidc-custody-state.js";
import { listManualFoldSources } from "../context-sources/store.js";
import { getAllFlowTriggerSubscriptions } from "../flowdown/list.js";
import { readJsonFileStrict } from "../infra/pairing-files.js";
import { resolvePlatformSessionsPath } from "../infra/platform-sessions.js";
import { findStoredMemoryAccountsByVaultItemId } from "../memory-providers/accounts/store.js";
import {
  MANAGED_INFRASTRUCTURE_SOURCE_TYPE,
  MANAGED_OIDC_CLIENT_SECRET_ENV_NAME,
  PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
} from "./managed-items.js";
import {
  MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID,
  PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
  PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
} from "./platform-sign-in-custody.js";
import {
  findNativePlayerOneVaultReferencePaths,
  registerVaultItemReferenceSource,
  type VaultItemReference,
  type VaultItemReferenceSource,
} from "./references.js";
import type { VaultStoredItem } from "./types.js";

type FoldSourceReferenceRecord = {
  id: string;
  name: string;
  config: Record<string, unknown>;
};

type FlowTriggerReferenceRecord = {
  id: string;
  flowName: string;
  workspaceId: string;
  declaration: Record<string, unknown>;
};

type RouterManagementKeyProviderRecord = {
  id: string;
  type: string;
  baseUrl?: string;
  meta?: Record<string, unknown>;
};

type MemoryAccountReferenceRecord = {
  id: string;
  name: string;
  provider: string;
  url: string;
};

export type VaultReferenceSourceDependencies = {
  listFoldSources: () => readonly FoldSourceReferenceRecord[];
  listFlowTriggers: () => Promise<readonly FlowTriggerReferenceRecord[]>;
  findProvidersByRouterManagementKey?: (itemId: string) => readonly RouterManagementKeyProviderRecord[];
  findMemoryAccountsByVaultItemId?: (itemId: string) => readonly MemoryAccountReferenceRecord[];
  readPlatformSessionsIndex?: () => Promise<Record<string, unknown> | null>;
  isManagedOidcClientSecretInUse?: (itemId: string) => boolean;
};

function nativeReference(
  referenceId: string,
  source: string,
  location: string,
  consumer: string,
  purpose: string,
  kind: VaultItemReference["kind"] = "native-ref",
): VaultItemReference {
  return {
    referenceId,
    kind,
    source,
    location,
    consumer,
    purpose,
  };
}

export function createPlayerOneVaultReferenceSource(
  dependencies: VaultReferenceSourceDependencies,
): VaultItemReferenceSource {
  return {
    id: "player-one-plugin-integrations",
    async listReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
      const references: VaultItemReference[] = [];

      for (const source of dependencies.listFoldSources()) {
        for (const path of findNativePlayerOneVaultReferencePaths(source.config, item.id)) {
          references.push(
            nativeReference(
              `fold:${source.id}:${path}`,
              "fold-sources",
              `Fold source ${source.name} (${source.id}) · config.${path}`,
              `fold:${source.id}`,
              "Authenticate a Fold context source",
            ),
          );
        }
      }

      for (const trigger of await dependencies.listFlowTriggers()) {
        for (const path of findNativePlayerOneVaultReferencePaths(trigger.declaration, item.id)) {
          references.push(
            nativeReference(
              `flow:${trigger.id}:${path}`,
              "flow-triggers",
              `Flow ${trigger.flowName} (${trigger.workspaceId}) · trigger ${trigger.id} · declaration.${path}`,
              `flow:${trigger.id}`,
              "Run a compiled flow trigger",
            ),
          );
        }
      }

      for (const alias of item.metadata.aliases) {
        const slot = dynamicToolSecretSlotOf(alias);
        if (!slot) {
          continue;
        }
        references.push(
          nativeReference(
            `dynamic-tool:${slot}`,
            "dynamic-tools",
            `Dynamic tool secret slot ${slot}`,
            "dynamic-tools",
            "Inject into a configured dynamic tool",
            "integration-link",
          ),
        );
      }

      for (const provider of dependencies.findProvidersByRouterManagementKey?.(item.id) ?? []) {
        const label =
          typeof provider.meta?.label === "string" && provider.meta.label.trim()
            ? provider.meta.label.trim()
            : undefined;
        const display = label && label !== provider.id ? `${label} (${provider.id})` : provider.id;
        references.push(
          nativeReference(
            `router-management-key:${provider.id}`,
            "router-management-key",
            `Router ${display} · management key`,
            `provider:${provider.id}`,
            "Authenticate the router management panel and account sync",
            "integration-link",
          ),
        );
      }

      for (const account of dependencies.findMemoryAccountsByVaultItemId?.(item.id) ?? []) {
        references.push(
          nativeReference(
            `memory-account:${account.id}`,
            "memory-accounts",
            `Memory account ${account.name} (${account.provider}) · ${account.url}`,
            `memory-account:${account.id}`,
            "Authenticate a connected memory account",
          ),
        );
      }

      const provenance = item.metadata.provenance;
      if (
        provenance?.sourceType === MANAGED_INFRASTRUCTURE_SOURCE_TYPE &&
        (provenance.sourceId === MANAGED_OIDC_CLIENT_SECRET_SOURCE_ID ||
          provenance.sourceName === MANAGED_OIDC_CLIENT_SECRET_ENV_NAME)
      ) {
        const activeOidcSecret =
          dependencies.isManagedOidcClientSecretInUse?.(item.id) ??
          (getVaultManagedOidcClientSecretId() === item.id ||
            Boolean(process.env.PLAYER_ONE_OIDC_ISSUER?.trim() && process.env.PLAYER_ONE_OIDC_CLIENT_ID?.trim()));
        if (activeOidcSecret) {
          references.push(
            nativeReference(
              "platform-sign-in:oidc-client-secret",
              "platform-sign-in",
              "Sign in with Player One · instance OIDC client secret",
              PLATFORM_OIDC_INTEGRATION_PRINCIPAL,
              "Authenticate Sign in with Player One and platform instance tokens",
              "integration-link",
            ),
          );
        }
      }

      if (provenance?.sourceType === PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE && item.status === "active") {
        const rawSessions = dependencies.readPlatformSessionsIndex
          ? await dependencies.readPlatformSessionsIndex()
          : await readJsonFileStrict<Record<string, unknown>>(resolvePlatformSessionsPath());
        if (rawSessions && findNativePlayerOneVaultReferencePaths(rawSessions, item.id).length > 0) {
          references.push(
            nativeReference(
              `platform-sign-in-session:${item.id}`,
              "platform-sessions",
              "Active Sign in with Player One browser session",
              PLATFORM_SIGN_IN_SESSION_INTEGRATION_PRINCIPAL,
              "Maintain an active Sign in with Player One browser session",
            ),
          );
        }
      }

      return references;
    },
  };
}

export function registerPlayerOneVaultReferenceSources(): void {
  registerVaultItemReferenceSource(
    createPlayerOneVaultReferenceSource({
      listFoldSources: () => listManualFoldSources(),
      listFlowTriggers: () => getAllFlowTriggerSubscriptions(),
      findProvidersByRouterManagementKey: (itemId) => findProvidersByRouterManagementKey(itemId),
      findMemoryAccountsByVaultItemId: (itemId) => findStoredMemoryAccountsByVaultItemId(itemId),
    }),
  );
}

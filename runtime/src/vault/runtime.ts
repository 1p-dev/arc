import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { getAuthStoreLoadError, loadAuthProfileStore } from "../agents/auth-profiles/store.js";
import { readConfigFileSnapshot } from "../config/config.js";
import type { SecretRef } from "../config/types.secrets.js";
import { onProjectsChanged } from "../projects/events.js";
import type { VaultSecretRefResolver } from "../secrets/resolve.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { loadVaultKeyProviderFromEnvironment, type VaultKeyProvider } from "./key-provider.js";
import {
  findNativePlayerOneVaultReferencePaths,
  listRegisteredVaultItemReferences,
  VaultReferenceCheckError,
  type VaultItemReference,
} from "./references.js";
import { notifyVaultRequestEnded } from "./request-lifecycle.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultStoredItem, VaultStoreStatus } from "./types.js";
import { notifyVaultUnlocked } from "./unlock-listeners.js";

type VaultRuntimeOptions = {
  dbPath?: string;
  keyProvider?: VaultKeyProvider;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
};

type VaultRuntimeState = {
  store: VaultStore;
  service?: VaultService;
  servicePromise?: Promise<VaultService>;
  unsubscribeProjects?: () => void;
};

type VaultRuntimeGlobalState = {
  runtime?: VaultRuntimeState;
  testOptions?: VaultRuntimeOptions;
};

/**
 * The plugin loader compiles `player-one/plugin-sdk/*` into its own module
 * registry, so this file is evaluated once per module graph and a module-level
 * `runtime` would exist once per graph too. Park it on `globalThis` under a
 * registry symbol instead: every graph then shares one VaultStore, so one sqlite
 * handle, one key provider and one service. With a file-backed database the
 * copies merely duplicated work; with `:memory:` they diverged outright and a
 * plugin-written credential was unreadable from core.
 */
const VAULT_RUNTIME_STATE_KEY = Symbol.for("player-one.vault.runtimeState");
const VAULT_UNLOCK_HOOKS_KEY = Symbol.for("player-one.vault.unlockHooks");

type VaultUnlockedHook = () => Promise<void> | void;

const state = resolveGlobalSingleton<VaultRuntimeGlobalState>(VAULT_RUNTIME_STATE_KEY, () => ({}));
const unlockHookServiceScope = new AsyncLocalStorage<VaultService>();

async function awaitVaultUnlockedHooks(service: VaultService): Promise<void> {
  const hooks = resolveGlobalSingleton<Set<VaultUnlockedHook>>(VAULT_UNLOCK_HOOKS_KEY, () => new Set());
  if (hooks.size === 0) {
    return;
  }
  await unlockHookServiceScope.run(service, async () => {
    // A hook may unregister itself while it runs; a Set allows that during iteration.
    for (const hook of hooks) {
      try {
        await hook();
      } catch {
        // Keep Vault unlock resilient if an unlock hook fails; deferred migrations retry on next boot.
      }
    }
  });
}

function nativeReferences(source: string, consumer: string, root: unknown, itemId: string): VaultItemReference[] {
  try {
    return findNativePlayerOneVaultReferencePaths(root, itemId).map((location) => ({
      referenceId: `${source}:${location}`,
      kind: "native-ref",
      source,
      location,
      consumer,
    }));
  } catch (error) {
    throw new VaultReferenceCheckError(source, error);
  }
}

async function resolveVaultItemReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
  let snapshot: Awaited<ReturnType<typeof readConfigFileSnapshot>>;
  try {
    snapshot = await readConfigFileSnapshot();
  } catch (error) {
    throw new VaultReferenceCheckError("gateway-config", error);
  }
  if (snapshot.exists && !snapshot.valid) {
    throw new VaultReferenceCheckError("gateway-config");
  }

  let authStore: ReturnType<typeof loadAuthProfileStore>;
  try {
    authStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  } catch (error) {
    throw new VaultReferenceCheckError("auth-profiles", error);
  }
  const authStoreError = getAuthStoreLoadError();
  if (authStoreError) {
    throw new VaultReferenceCheckError("auth-profiles");
  }

  return [
    ...nativeReferences("gateway-config", "gateway-config", snapshot.config, item.id),
    ...nativeReferences("auth-profiles", "provider-auth", authStore, item.id),
    ...(await listRegisteredVaultItemReferences(item)),
  ];
}

function createRuntime(): VaultRuntimeState {
  const options = state.testOptions ?? {};
  const env = options.env ?? process.env;
  return {
    store: new VaultStore({
      dbPath: options.dbPath,
      keyProvider:
        options.keyProvider ??
        loadVaultKeyProviderFromEnvironment(env, {
          stateDir: options.dbPath ? path.dirname(options.dbPath) : undefined,
          vaultDbPath: options.dbPath,
        }),
    }),
  };
}

function getRuntime(): VaultRuntimeState {
  state.runtime ??= createRuntime();
  return state.runtime;
}

/**
 * The store this process already has open, for background maintenance (the
 * read-audit trim), or undefined when nothing has opened the vault yet.
 * Never opens one: maintenance must not create a database as a side effect.
 */
export function getOpenVaultStoreForMaintenance(): VaultStore | undefined {
  return state.runtime?.store;
}

/**
 * The service this process already has initialized, for the tool-result mask
 * (`agents/tool-result-mask/secrets.ts`), or undefined when nothing has yet.
 * Never opens, creates or unlocks the vault: masking a tool result must not
 * be what brings a vault into being.
 */
export function getOpenVaultServiceForMasking(): VaultService | undefined {
  return state.runtime?.service;
}

export async function getVaultRuntimeStatus(): Promise<VaultStoreStatus> {
  return await getRuntime().store.getStatus();
}

export type VaultMigrationClaim = { status: "acquired"; token: string } | { status: "complete" } | { status: "busy" };

export async function isVaultMigrationComplete(id: string): Promise<boolean> {
  return getRuntime().store.isMigrationComplete(id);
}

export async function claimVaultMigration(id: string): Promise<VaultMigrationClaim> {
  const token = `process:${process.pid}:${randomUUID()}`; // secret-scan-ok: migration lease
  const status = getRuntime().store.claimMigration(id, token);
  return status === "acquired" ? { status, token } : { status };
}

export async function completeVaultMigration(id: string, token: string): Promise<void> {
  getRuntime().store.completeMigration(id, token);
}

export async function releaseVaultMigration(id: string, token: string): Promise<void> {
  getRuntime().store.releaseMigration(id, token);
}

export async function reloadVaultKeyProviderFromEnvironment(): Promise<VaultStoreStatus> {
  const keyProvider = loadVaultKeyProviderFromEnvironment();
  if (!keyProvider) {
    throw new Error("Vault key provider is not configured");
  }
  const runtimeState = getRuntime();
  await runtimeState.store.unlock(keyProvider);
  const status = await runtimeState.store.getStatus();
  if (status.state === "unlocked") {
    if (runtimeState.service) {
      await runtimeState.service.initialize();
      await awaitVaultUnlockedHooks(runtimeState.service);
    } else {
      await getVaultService().catch(() => undefined);
    }
    await notifyVaultUnlocked();
  }
  return status;
}

/**
 * The project a vault item belongs to, read from its row without unlocking the vault (the project is not secret), or
 * undefined when the item is in none or is unknown. Throws when the store cannot be read: a caller that must not
 * guess a project treats that as "not known".
 */
export function readVaultItemProjectId(itemId: string): string | undefined {
  return getRuntime().store.itemProjectId(itemId);
}

export async function forgetFlowVaultPrincipals(input: {
  workspaceId: string;
  flowName?: string;
}): Promise<{ grantsRemoved: number; bindingsRevoked: number; requestsCancelled: number }> {
  if (state.runtime?.service) {
    return await state.runtime.service.forgetFlowPrincipals(input);
  }
  const result = getRuntime().store.forgetFlowPrincipals(input);
  for (const requestId of result.cancelledRequestIds) {
    await notifyVaultRequestEnded({ kind: "access", requestId, status: "cancelled" });
  }
  return {
    grantsRemoved: result.grantsRemoved,
    bindingsRevoked: result.bindingsRevoked,
    requestsCancelled: result.requestsCancelled,
  };
}

export async function getVaultService(): Promise<VaultService> {
  const scopedService = unlockHookServiceScope.getStore();
  if (scopedService) {
    return scopedService;
  }
  const runtimeState = getRuntime();
  if (runtimeState.service) {
    return runtimeState.service;
  }
  runtimeState.servicePromise ??= (async () => {
    const service = new VaultService({
      store: runtimeState.store,
      referenceResolver: resolveVaultItemReferences,
    });
    await service.initialize();
    if (getOpenVaultStoreForMaintenance() !== runtimeState.store) {
      return service;
    }
    runtimeState.unsubscribeProjects = onProjectsChanged((event) => {
      const projectId = event.projectId?.trim();
      const agentId = event.entityType === "agent" ? event.entityId?.trim() : undefined;
      if (event.action === "delete" && projectId) {
        service.invalidateProjectSessions({ projectIds: [projectId] });
      } else if (agentId && event.action === "delete_links") {
        service.invalidateProjectSessions({ agentId, allProjects: true });
      } else if (agentId && (event.action === "unlink" || event.action === "link_delete" || event.action === "set")) {
        const projectIds = event.action === "set" ? event.removedProjectIds : projectId ? [projectId] : undefined;
        service.invalidateProjectSessions({ projectIds, agentId });
      }
    });
    await awaitVaultUnlockedHooks(service);
    runtimeState.service = service;
    return service;
  })();
  try {
    return await runtimeState.servicePromise;
  } catch (error) {
    runtimeState.servicePromise = undefined;
    throw error;
  }
}

/**
 * Produces a request-bound resolver. The caller supplies the integration,
 * project, consumer and purpose context; no authority is inferred from the ref.
 */
export function createVaultSecretRefResolver(context: VaultAuthorizationContext): VaultSecretRefResolver {
  if (context.principalType !== "integration") {
    throw new Error("Native VaultRef resolution requires an integration principal");
  }
  return async (ref: SecretRef): Promise<string> => {
    if (ref.source !== "vault" || ref.provider !== "player-one") {
      throw new Error("Unsupported native VaultRef");
    }
    const service = await getVaultService();
    return (await service.resolveForIntegration(context, ref.id)).toString("utf8");
  };
}

export function setVaultRuntimeOptionsForTests(options: VaultRuntimeOptions): void {
  closeVaultRuntimeForTests();
  state.testOptions = options;
}

export function closeVaultRuntimeForTests(): void {
  state.runtime?.unsubscribeProjects?.();
  state.runtime?.store.close();
  state.runtime = undefined;
  state.testOptions = undefined;
}

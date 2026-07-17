import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { SecretRef } from "../config/types.secrets.js";
import type { VaultSecretRefResolver } from "../secrets/resolve.js";
import { loadVaultKeyProviderFromEnvironment, type VaultKeyProvider } from "./key-provider.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultStoreStatus } from "./types.js";

type VaultRuntimeOptions = {
  dbPath?: string;
  keyProvider?: VaultKeyProvider;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
};

type VaultRuntimeState = {
  store: VaultStore;
  service?: VaultService;
  servicePromise?: Promise<VaultService>;
};

let runtime: VaultRuntimeState | undefined;
let testOptions: VaultRuntimeOptions | undefined;

function createRuntime(): VaultRuntimeState {
  const options = testOptions ?? {};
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
  runtime ??= createRuntime();
  return runtime;
}

export async function getVaultRuntimeStatus(): Promise<VaultStoreStatus> {
  return await getRuntime().store.getStatus();
}

export type VaultMigrationClaim =
  | { status: "acquired"; token: string }
  | { status: "complete" }
  | { status: "busy" };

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
  const state = getRuntime();
  await state.store.unlock(keyProvider);
  return await state.store.getStatus();
}

export async function getVaultService(): Promise<VaultService> {
  const state = getRuntime();
  if (state.service) {
    return state.service;
  }
  state.servicePromise ??= (async () => {
    const service = new VaultService({ store: state.store });
    await service.initialize();
    state.service = service;
    return service;
  })();
  try {
    return await state.servicePromise;
  } catch (error) {
    state.servicePromise = undefined;
    throw error;
  }
}

/**
 * Produces a request-bound resolver. The caller supplies the integration,
 * project, consumer and purpose context; no authority is inferred from the ref.
 */
export function createVaultSecretRefResolver(
  context: VaultAuthorizationContext,
): VaultSecretRefResolver {
  if (context.principalType !== "integration") {
    throw new Error("Native VaultRef resolution requires an integration principal");
  }
  return async (ref: SecretRef): Promise<string> => {
    if (ref.source !== "vault" || ref.provider !== "easy") {
      throw new Error("Unsupported native VaultRef");
    }
    const service = await getVaultService();
    return (await service.resolveForIntegration(context, ref.id)).toString("utf8");
  };
}

export function setVaultRuntimeOptionsForTests(options: VaultRuntimeOptions): void {
  closeVaultRuntimeForTests();
  testOptions = options;
}

export function closeVaultRuntimeForTests(): void {
  runtime?.store.close();
  runtime = undefined;
  testOptions = undefined;
}

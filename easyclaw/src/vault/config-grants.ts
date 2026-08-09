import type { OpenClawConfig } from "../config/config.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { isNativeEasyVaultRef } from "../secrets/runtime-shared.js";
import { discoverConfigSecretTargets } from "../secrets/target-registry.js";
import { vaultConsumerForSecretPath } from "../secrets/vault-resolution.js";
import type { VaultService } from "./service.js";
import type { VaultAuthorizationContext, VaultGrant } from "./types.js";

// Operator capture initially grants an item to its project, while runtime
// consumers authorize as integration principals. Config is the authoritative
// link between the item and its consumer, so reconciliation may add a missing
// global `use` grant. It never changes or overrides existing integration policy.

export type ConfigVaultGrantTarget = {
  itemId: string;
  /** Stable integration principal used by runtime secret resolution. */
  principalId: string;
  /** Config path the ref was found at, for safe logging. */
  configPath: string;
};

export type ConfigVaultGrantReconcileResult = {
  granted: ConfigVaultGrantTarget[];
  alreadyGranted: number;
  blocked: ConfigVaultGrantTarget[];
  failures: Array<{ target: ConfigVaultGrantTarget; error: string }>;
};

/**
 * Find native Easy Vault refs that the runtime secret resolver can consume.
 *
 * The target registry and consumer mapper are shared with runtime resolution so
 * account-scoped channels and plugin-specific consumers receive the exact
 * principal they later authorize as.
 */
export function collectConfigVaultGrantTargets(config: OpenClawConfig): ConfigVaultGrantTarget[] {
  const defaults = config.secrets?.defaults;
  const targets: ConfigVaultGrantTarget[] = [];

  for (const target of discoverConfigSecretTargets(config)) {
    const ref =
      coerceSecretRef(target.refValue, defaults) ?? coerceSecretRef(target.value, defaults);
    if (!ref || !isNativeEasyVaultRef(ref)) {
      continue;
    }
    targets.push({
      itemId: ref.id,
      principalId: vaultConsumerForSecretPath(target.path),
      configPath: target.path,
    });
  }

  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.itemId}::${target.principalId}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function isMatchingIntegrationGrant(grant: VaultGrant, principalId: string): boolean {
  return grant.principalType === "integration" && grant.principalId === principalId;
}

function authorizesProjectlessRuntimeUse(grant: VaultGrant, now: number): boolean {
  return (
    grant.projectId === undefined &&
    grant.effect === "allow" &&
    grant.actions.includes("use") &&
    (grant.expiresAt === undefined || grant.expiresAt > now)
  );
}

/** Ensure every config-referenced native Vault item is usable by its runtime consumer. */
export async function reconcileConfigVaultGrants(params: {
  getService: () => Promise<VaultService>;
  context: VaultAuthorizationContext;
  config: OpenClawConfig;
  logger?: { info: (message: string) => void; warn: (message: string) => void };
}): Promise<ConfigVaultGrantReconcileResult> {
  const targets = collectConfigVaultGrantTargets(params.config);
  const result: ConfigVaultGrantReconcileResult = {
    granted: [],
    alreadyGranted: 0,
    blocked: [],
    failures: [],
  };
  if (targets.length === 0) {
    return result;
  }
  const service = await params.getService();

  for (const target of targets) {
    try {
      const grants = await service.listItemGrants(params.context, target.itemId);
      const matchingGrants = grants.filter((grant) =>
        isMatchingIntegrationGrant(grant, target.principalId),
      );
      const now = Date.now();
      const activeUseDeny = matchingGrants.some(
        (grant) =>
          grant.effect === "deny" &&
          grant.actions.includes("use") &&
          (grant.expiresAt === undefined || grant.expiresAt > now),
      );
      if (
        !activeUseDeny &&
        matchingGrants.some((grant) => authorizesProjectlessRuntimeUse(grant, now))
      ) {
        result.alreadyGranted += 1;
        continue;
      }
      if (matchingGrants.length > 0) {
        result.blocked.push(target);
        params.logger?.warn(
          `vault: left ${target.principalId} access unchanged at ${target.configPath} because existing integration policy does not authorize runtime use`,
        );
        continue;
      }
      await service.grantItem(params.context, {
        itemId: target.itemId,
        principalType: "integration",
        principalId: target.principalId,
        projectId: null,
        actions: ["use"],
      });
      result.granted.push(target);
      params.logger?.info(
        `vault: granted ${target.principalId} use of the secret at ${target.configPath}`,
      );
    } catch (error) {
      result.failures.push({ target, error: String(error) });
      params.logger?.warn(
        `vault: could not grant ${target.principalId} use of the secret at ${target.configPath}: ${String(error)}`,
      );
    }
  }

  return result;
}

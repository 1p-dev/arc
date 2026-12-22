import { isAwsDispatchEnvName } from "../agents/amazon-bedrock-region.js";
import { normalizeLegacyConfigEnv } from "../canon/legacy-names.js";
import { isChildProgramSteeringEnvVarName } from "../infra/child-program-env.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  isFixtureProviderEnvVarName,
  isOutboundTrustEnvVarName,
  normalizeEnvVarKey,
} from "../infra/host-env-security.js";
import { isRuntimeLocationEnvVarName } from "../infra/runtime-location-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { containsEnvVarReference } from "./env-substitution.js";
import type { PlayerOneConfig } from "./types.js";

/**
 * Names a config write must not reach, because config.patch and the agent's
 * update_config both write the env block and loadConfig copies it into
 * process.env; they stay the host's to set in its own environment. Beside the
 * exec policy's names: isAwsDispatchEnvName (agents/amazon-bedrock-region.ts)
 * the AWS endpoint overrides, skip-auth and the SDK's profile and credential
 * sources; isOutboundTrustEnvVarName (infra/host-env-security.ts) the TLS trust
 * and proxy switches and pi's Kimi OAuth host overrides;
 * isFixtureProviderEnvVarName (infra/host-env-security.ts) the development and
 * test fixture provider switches and ports; isRuntimeLocationEnvVarName
 * (infra/runtime-location-env.ts) the names that move the state dir, the config
 * file, the credential stores, the code the gateway loads and the programs it
 * runs; and isChildProgramSteeringEnvVarName (infra/child-program-env.ts) the
 * names that steer the programs the gateway spawns. The skill env path refuses
 * the same names through the same predicates, all but AWS_ENDPOINT_URL_S3.
 * PLAYER_ONE_RESTART_AT, which gateway.restart writes here, is none of them.
 */
export function isBlockedConfigEnvVar(key: string): boolean {
  return (
    isDangerousHostEnvVarName(key) ||
    isDangerousHostEnvOverrideVarName(key) ||
    isAwsDispatchEnvName(key) ||
    isOutboundTrustEnvVarName(key) ||
    isFixtureProviderEnvVarName(key) ||
    isRuntimeLocationEnvVarName(key) ||
    isChildProgramSteeringEnvVarName(key)
  );
}

const log = createSubsystemLogger("config/env");

/** Exported so a log sweep or a test matches the refusal exactly. */
export const CONFIG_ENV_VAR_REFUSED_EVENT = "config-env-var-refused";

const reportedRefusals = new Set<string>();

/**
 * A config that already sets a refused name (written before the name was
 * refused, or by hand) still loads: the name is skipped and said so, once per
 * name and process, never with its value.
 */
function reportRefusedConfigEnvVar(key: string): void {
  if (reportedRefusals.has(key)) {
    return;
  }
  reportedRefusals.add(key);
  log.warn(`config env var ${key} not applied: only the host's own environment may set it`, {
    evt: CONFIG_ENV_VAR_REFUSED_EVENT,
    name: key,
  });
}

function collectConfigEnvVarsByTarget(cfg?: PlayerOneConfig): Record<string, string> {
  // Names an older build set (EASY_RESTART_AT) apply under the name this build
  // reads (PLAYER_ONE_RESTART_AT), ruling 45. Validation renames them too, but
  // the boot read applies the file's env block before it validates.
  const envConfig = normalizeLegacyConfigEnv(cfg?.env);
  if (!envConfig) {
    return {};
  }

  const entries: Record<string, string> = {};

  if (envConfig.vars) {
    for (const [rawKey, value] of Object.entries(envConfig.vars)) {
      if (!value) {
        continue;
      }
      const key = normalizeEnvVarKey(rawKey, { portable: true });
      if (!key) {
        continue;
      }
      if (isBlockedConfigEnvVar(key)) {
        reportRefusedConfigEnvVar(key);
        continue;
      }
      entries[key] = value;
    }
  }

  for (const [rawKey, value] of Object.entries(envConfig)) {
    if (rawKey === "shellEnv" || rawKey === "vars") {
      continue;
    }
    if (typeof value !== "string" || !value.trim()) {
      continue;
    }
    const key = normalizeEnvVarKey(rawKey, { portable: true });
    if (!key) {
      continue;
    }
    if (isBlockedConfigEnvVar(key)) {
      reportRefusedConfigEnvVar(key);
      continue;
    }
    entries[key] = value;
  }

  return entries;
}

/** Test-only: forget which refusals were already reported. */
export const __testing = {
  resetReportedRefusals(): void {
    reportedRefusals.clear();
  },
};

export function collectConfigRuntimeEnvVars(cfg?: PlayerOneConfig): Record<string, string> {
  return collectConfigEnvVarsByTarget(cfg);
}

export function collectConfigServiceEnvVars(cfg?: PlayerOneConfig): Record<string, string> {
  return collectConfigEnvVarsByTarget(cfg);
}

/** @deprecated Use `collectConfigRuntimeEnvVars` or `collectConfigServiceEnvVars`. */
export function collectConfigEnvVars(cfg?: PlayerOneConfig): Record<string, string> {
  return collectConfigRuntimeEnvVars(cfg);
}

export function createConfigRuntimeEnv(
  cfg: PlayerOneConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  applyConfigEnvVars(cfg, env);
  return env;
}

export function applyConfigEnvVars(cfg: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): void {
  const entries = collectConfigRuntimeEnvVars(cfg);
  for (const [key, value] of Object.entries(entries)) {
    if (env[key]?.trim()) {
      continue;
    }
    // Skip values containing unresolved ${VAR} references — applyConfigEnvVars runs
    // before env substitution, so these would pollute process.env with literal placeholders
    // (e.g. process.env.PLAYER_ONE_GATEWAY_TOKEN = "${VAULT_TOKEN}") which downstream auth
    // resolution would accept as valid credentials.
    if (containsEnvVarReference(value)) {
      continue;
    }
    env[key] = value;
  }
}

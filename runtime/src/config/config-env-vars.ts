import { isAwsEndpointOverrideEnvName } from "../agents/amazon-bedrock-region.js";
import { normalizeLegacyConfigEnv } from "../canon/legacy-names.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  normalizeEnvVarKey,
} from "../infra/host-env-security.js";
import { PROXY_ENV_KEYS } from "../infra/net/proxy-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { containsEnvVarReference } from "./env-substitution.js";
import type { PlayerOneConfig } from "./types.js";

/**
 * AWS switches a config write must not reach: an endpoint override sends the
 * AWS SDK, and any Bedrock key with it, to a host of the writer's choosing,
 * and skip-auth turns request signing off. They stay the host's to set in its
 * own environment (config.patch and the agent's update_config both write the
 * env block, and loadConfig copies it into process.env).
 */
function isAwsDispatchSwitch(key: string): boolean {
  return isAwsEndpointOverrideEnvName(key) || key.toUpperCase() === "AWS_BEDROCK_SKIP_AUTH";
}

/**
 * Variables that move where pi's Kimi Code OAuth module sends a refresh token
 * (#14). The runtime's own Kimi exchange ignores them; refusing them here keeps
 * a config write from pointing pi's module at a host of the writer's choosing.
 */
const OAUTH_ENDPOINT_OVERRIDES: ReadonlySet<string> = new Set(["KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST"]);

function isOAuthEndpointOverride(key: string): boolean {
  return OAUTH_ENDPOINT_OVERRIDES.has(key.toUpperCase());
}

/**
 * Switches that decide which certificates every outbound TLS connection trusts
 * and which host it goes through, OAuth token exchanges included: certificate
 * checking, extra CAs and the proxy variables undici and child processes read
 * (infra/net/proxy-env.ts owns those names). Setting NODE_TLS_REJECT_UNAUTHORIZED
 * in process.env turns verification off for every later fetch, so a config write
 * must not reach any of them (#14 security review). They stay the host's to set
 * in its own environment.
 */
const TRANSPORT_TRUST_SWITCHES: ReadonlySet<string> = new Set([
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  ...PROXY_ENV_KEYS.map((key) => key.toUpperCase()),
]);

function isTransportTrustSwitch(key: string): boolean {
  return TRANSPORT_TRUST_SWITCHES.has(key.toUpperCase());
}

function isBlockedConfigEnvVar(key: string): boolean {
  return (
    isDangerousHostEnvVarName(key) ||
    isDangerousHostEnvOverrideVarName(key) ||
    isAwsDispatchSwitch(key) ||
    isOAuthEndpointOverride(key) ||
    isTransportTrustSwitch(key)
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

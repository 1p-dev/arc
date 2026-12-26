import type { PlayerOneConfig } from "../../config/config.js";
import { normalizeResolvedSecretInputString } from "../../config/types.secrets.js";
import { isChildProgramSteeringEnvVarName } from "../../infra/child-program-env.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  isDangerousHostEnvOverrideVarName,
  isDangerousHostEnvVarName,
  isFixtureProviderEnvVarName,
  isOutboundTrustEnvVarName,
} from "../../infra/host-env-security.js";
import { isRuntimeLocationEnvVarName } from "../../infra/runtime-location-env.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAwsDispatchEnvName } from "../amazon-bedrock-region.js";
import { sanitizeEnvVars, validateEnvVarValue } from "../sandbox/sanitize-env-vars.js";
import { resolveSkillConfig } from "./config.js";
import { resolveSkillKey } from "./frontmatter.js";
import { resolveSkillRuntimeConfig } from "./runtime-config.js";
import type { SkillEntry, SkillSnapshot } from "./types.js";

const log = createSubsystemLogger("env-overrides");

type EnvUpdate = { key: string };
type SkillConfig = NonNullable<ReturnType<typeof resolveSkillConfig>>;
type ActiveSkillEnvEntry = {
  baseline: string | undefined;
  value: string;
  count: number;
};

/**
 * Tracks env var keys that are currently injected by skill overrides.
 * Used by ACP harness spawn to strip skill-injected keys so they don't
 * leak to child processes (e.g., OPENAI_API_KEY leaking to Codex CLI).
 */
const activeSkillEnvEntries = new Map<string, ActiveSkillEnvEntry>();

/** Returns a snapshot of env var keys currently injected by skill overrides. */
export function getActiveSkillEnvKeys(): ReadonlySet<string> {
  return new Set(activeSkillEnvEntries.keys());
}

function acquireActiveSkillEnvKey(key: string, value: string): boolean {
  const active = activeSkillEnvEntries.get(key);
  if (active) {
    active.count += 1;
    if (process.env[key] === undefined) {
      process.env[key] = active.value;
    }
    return true;
  }
  if (process.env[key] !== undefined) {
    return false;
  }
  activeSkillEnvEntries.set(key, {
    baseline: process.env[key],
    value,
    count: 1,
  });
  return true;
}

function releaseActiveSkillEnvKey(key: string) {
  const active = activeSkillEnvEntries.get(key);
  if (!active) {
    return;
  }
  active.count -= 1;
  if (active.count > 0) {
    if (process.env[key] === undefined) {
      process.env[key] = active.value;
    }
    return;
  }
  activeSkillEnvEntries.delete(key);
  if (active.baseline === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = active.baseline;
  }
}

type SanitizedSkillEnvOverrides = {
  allowed: Record<string, string>;
  blocked: string[];
  warnings: string[];
};

// Always block skill env overrides that can alter runtime loading or host execution behavior.
const SKILL_ALWAYS_BLOCKED_ENV_PATTERNS: ReadonlyArray<RegExp> = [/^OPENSSL_CONF$/i];

function matchesAnyPattern(value: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

/**
 * The one AWS endpoint override a skill may set: an S3-compatible store
 * (operator ruling, 2026-10-19). Every other AWS dispatch name is refused here,
 * the generic AWS_ENDPOINT_URL and AWS_ENDPOINT_URL_STS, _SSO and _SSO_OIDC
 * included, since the clients that fetch credentials read those.
 */
const SKILL_ALLOWED_AWS_ENV_KEYS: ReadonlySet<string> = new Set(["AWS_ENDPOINT_URL_S3"]);

function isSkillRefusedAwsEnvName(key: string): boolean {
  return isAwsDispatchEnvName(key) && !SKILL_ALLOWED_AWS_ENV_KEYS.has(key.trim().toUpperCase());
}

// A skill's env is written into the gateway's own process.env for the run, so
// the names that move or untrust the gateway's outbound requests (TLS checks,
// proxies, OAuth hosts) are refused here as they are for config env, and so
// are the AWS dispatch names (endpoint overrides, skip-auth, the SDK's profile
// and credential sources), which the gateway's own AWS calls read from there
// (#14), all but AWS_ENDPOINT_URL_S3. The names that move the state dir, the
// config file, the credential stores, the code the gateway loads or
// the programs it runs are refused too: a skill pointing PLAYER_ONE_STATE_DIR
// at its workspace made the next config read load that workspace's .env, and
// what dotenv added outlived the skill's revert. And because every child the
// gateway spawns inherits that process.env, the exec policy's override names
// (GIT_SSH_COMMAND, GIT_CONFIG_*, NPM_CONFIG_*, EDITOR, PAGER and the rest) and
// the names that steer the programs the gateway runs (PYTHONUSERBASE,
// GIT_TEMPLATE_DIR, the package indexes) are refused as config env refuses them.
function isAlwaysBlockedSkillEnvKey(key: string): boolean {
  return (
    isDangerousHostEnvVarName(key) ||
    isDangerousHostEnvOverrideVarName(key) ||
    isChildProgramSteeringEnvVarName(key) ||
    isOutboundTrustEnvVarName(key) ||
    isFixtureProviderEnvVarName(key) ||
    isRuntimeLocationEnvVarName(key) ||
    isSkillRefusedAwsEnvName(key) ||
    matchesAnyPattern(key, SKILL_ALWAYS_BLOCKED_ENV_PATTERNS)
  );
}

function sanitizeSkillEnvOverrides(params: {
  overrides: Record<string, string>;
  allowedSensitiveKeys: Set<string>;
}): SanitizedSkillEnvOverrides {
  if (Object.keys(params.overrides).length === 0) {
    return { allowed: {}, blocked: [], warnings: [] };
  }

  const result = sanitizeEnvVars(params.overrides);
  const allowed: Record<string, string> = {};
  const blocked = new Set<string>();
  const warnings = [...result.warnings];

  for (const [key, value] of Object.entries(result.allowed)) {
    if (isAlwaysBlockedSkillEnvKey(key)) {
      blocked.add(key);
      continue;
    }
    allowed[key] = value;
  }

  for (const key of result.blocked) {
    if (isAlwaysBlockedSkillEnvKey(key) || !params.allowedSensitiveKeys.has(key)) {
      blocked.add(key);
      continue;
    }
    const value = params.overrides[key];
    if (!value) {
      continue;
    }
    const warning = validateEnvVarValue(value);
    if (warning) {
      if (warning === "Contains null bytes") {
        blocked.add(key);
        continue;
      }
      warnings.push(`${key}: ${warning}`);
    }
    allowed[key] = value;
  }

  return { allowed, blocked: [...blocked], warnings };
}

function summarizeSkillEnvError(error: unknown): string {
  // Never log credential references (e.g. `SecretRef "vault:..."`) or raw tokens.
  const sanitized = formatErrorMessage(error)
    .replace(/SecretRef\s+"[^"]*"/g, "SecretRef")
    .replace(/\s+/g, " ")
    .trim();
  return sanitized.length > 240 ? `${sanitized.slice(0, 239)}…` : sanitized;
}

function applySkillConfigEnvOverrides(params: {
  updates: EnvUpdate[];
  skillConfig: SkillConfig;
  primaryEnv?: string | null;
  requiredEnv?: string[] | null;
  skillKey: string;
}) {
  const { updates, skillConfig, primaryEnv, requiredEnv, skillKey } = params;
  // Disabled skills are skipped by collectSkillAssignments, leaving their
  // SecretRefs intentionally unresolved in the active runtime snapshot, and
  // must not inject process.env overrides.
  if (skillConfig.enabled === false) {
    return;
  }
  try {
    const allowedSensitiveKeys = new Set<string>();
    const normalizedPrimaryEnv = primaryEnv?.trim();
    if (normalizedPrimaryEnv) {
      allowedSensitiveKeys.add(normalizedPrimaryEnv);
    }
    for (const envName of requiredEnv ?? []) {
      const trimmedEnv = envName.trim();
      if (trimmedEnv) {
        allowedSensitiveKeys.add(trimmedEnv);
      }
    }

    const pendingOverrides: Record<string, string> = {};
    if (skillConfig.env) {
      for (const [rawKey, envValue] of Object.entries(skillConfig.env)) {
        const envKey = rawKey.trim();
        const hasExternallyManagedValue = process.env[envKey] !== undefined && !activeSkillEnvEntries.has(envKey);
        if (!envKey || !envValue || hasExternallyManagedValue) {
          continue;
        }
        const resolved = normalizeResolvedSecretInputString({
          value: envValue,
          path: `skills.entries.${skillKey}.env.${envKey}`,
        });
        if (resolved) {
          pendingOverrides[envKey] = resolved;
        }
      }
    }

    const resolvedApiKey =
      normalizeResolvedSecretInputString({
        value: skillConfig.apiKey,
        path: `skills.entries.${skillKey}.apiKey`,
      }) ?? "";
    const canInjectPrimaryEnv =
      normalizedPrimaryEnv &&
      (process.env[normalizedPrimaryEnv] === undefined || activeSkillEnvEntries.has(normalizedPrimaryEnv));
    if (canInjectPrimaryEnv && resolvedApiKey) {
      if (!pendingOverrides[normalizedPrimaryEnv]) {
        pendingOverrides[normalizedPrimaryEnv] = resolvedApiKey;
      }
    }

    const sanitized = sanitizeSkillEnvOverrides({
      overrides: pendingOverrides,
      allowedSensitiveKeys,
    });

    if (sanitized.blocked.length > 0) {
      log.warn(`Blocked skill env overrides for ${skillKey}: ${sanitized.blocked.join(", ")}`);
    }
    if (sanitized.warnings.length > 0) {
      log.warn(`Suspicious skill env overrides for ${skillKey}: ${sanitized.warnings.join(", ")}`);
    }

    for (const [envKey, envValue] of Object.entries(sanitized.allowed)) {
      if (!acquireActiveSkillEnvKey(envKey, envValue)) {
        continue;
      }
      updates.push({ key: envKey });
      process.env[envKey] = activeSkillEnvEntries.get(envKey)?.value ?? envValue;
    }
  } catch (error) {
    // One bad skill's env or unresolved SecretRef must never block a turn or compaction.
    log.warn(`Skipping skill env overrides for ${skillKey}: ${summarizeSkillEnvError(error)}`);
  }
}

function createEnvReverter(updates: EnvUpdate[]) {
  return () => {
    for (const update of updates) {
      releaseActiveSkillEnvKey(update.key);
    }
  };
}

export function applySkillEnvOverrides(params: { skills: SkillEntry[]; config?: PlayerOneConfig }) {
  const { skills } = params;
  const config = resolveSkillRuntimeConfig(params.config);
  const updates: EnvUpdate[] = [];

  for (const entry of skills) {
    const skillKey = resolveSkillKey(entry.skill, entry);
    const skillConfig = resolveSkillConfig(config, skillKey);
    if (!skillConfig) {
      continue;
    }

    applySkillConfigEnvOverrides({
      updates,
      skillConfig,
      primaryEnv: entry.metadata?.primaryEnv,
      requiredEnv: entry.metadata?.requires?.env,
      skillKey,
    });
  }

  return createEnvReverter(updates);
}

export function applySkillEnvOverridesFromSnapshot(params: { snapshot?: SkillSnapshot; config?: PlayerOneConfig }) {
  const { snapshot } = params;
  const config = resolveSkillRuntimeConfig(params.config);
  if (!snapshot) {
    return () => {};
  }
  const updates: EnvUpdate[] = [];

  for (const skill of snapshot.skills) {
    const skillConfig = resolveSkillConfig(config, skill.name);
    if (!skillConfig) {
      continue;
    }

    applySkillConfigEnvOverrides({
      updates,
      skillConfig,
      primaryEnv: skill.primaryEnv,
      requiredEnv: skill.requiredEnv,
      skillKey: skill.name,
    });
  }

  return createEnvReverter(updates);
}

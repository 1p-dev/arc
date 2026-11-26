import fs from "node:fs";
import path from "node:path";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import {
  upsertAuthProfileWithLock,
  upsertAuthProfileVaultBacked,
  upsertOAuthAccountProfileVaultBacked,
} from "../agents/auth-profiles/profiles.js";
import type { AuthProfileCredential, SecretBearingCredential } from "../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../agents/provider-id.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { coerceSecretRef, type SecretInput, type SecretRef } from "../config/types.secrets.js";
import { getProviderEnvVars } from "../secrets/provider-env-vars.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import type { SecretInputMode } from "./provider-auth-types.js";

const ENV_REF_PATTERN = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

const resolveAuthAgentDir = (agentDir?: string) => agentDir ?? resolvePlayerOneCodingAgentDir();

export type ApiKeyStorageOptions = {
  secretInputMode?: SecretInputMode;
};

export type WriteOAuthCredentialsOptions = {
  syncSiblingAgents?: boolean;
};

/** Persist one provider-auth result and return the collision-safe profile id. */
type StoredProviderProfile = { profileId: string; credential: SecretBearingCredential }; // secret-scan-ok: a type

export async function storeProviderAuthProfile(params: {
  preferredProfileId: string;
  credential: AuthProfileCredential; // secret-scan-ok
  agentDir?: string;
}): Promise<StoredProviderProfile> {
  // A provider's sign-in never makes a sign-in held on a computer (canon `machine-sign-in.ts`): only the read on that
  // computer writes one, so a plugin that returns one is refused before anything is stored.
  if (params.credential.type === "machine") {
    throw new Error(
      `Provider sign-in returned a sign-in held on a computer for ${params.preferredProfileId}; refused.`,
    );
  }
  if (params.credential.type === "oauth") {
    const stored = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: params.preferredProfileId,
      credential: params.credential,
      agentDir: params.agentDir,
    });
    return { profileId: stored.profileId, credential: stored.credential };
  }
  const credential = await upsertAuthProfileVaultBacked({
    profileId: params.preferredProfileId,
    credential: params.credential,
    agentDir: params.agentDir,
  });
  if (credential.type === "machine") {
    throw new Error(`Auth profile ${params.preferredProfileId} was stored as a sign-in held on a computer; refused.`);
  }
  return { profileId: params.preferredProfileId, credential };
}

function parseEnvSecretRefName(value: string): string | undefined {
  return ENV_REF_PATTERN.exec(value)?.[1];
}

function resolveProviderDefaultEnvVar(provider: string): string {
  const envVars = getProviderEnvVars(provider);
  const envVar = envVars?.find((candidate) => candidate.trim().length > 0);
  if (!envVar) {
    throw new Error(`Provider "${provider}" does not have a default env var mapping for secret-input-mode=ref.`);
  }
  return envVar;
}

/**
 * The key an environment variable holds, imported: a profile that only
 * references the environment is not a provider connection (operator,
 * 2026-11-13), so the key itself is stored, in the Vault, as the one-click
 * import on the Accounts page does. The value never leaves this process
 * except into the store.
 */
function importEnvironmentKey(provider: string, envVar: string): string {
  const value = normalizeSecretInput(process.env[envVar]);
  if (!value) {
    throw new Error(`Environment variable "${envVar}" is missing or empty, so there is no ${provider} key to import.`);
  }
  return value;
}

/**
 * What a provider's API-key profile stores. A key, or a reference to a file
 * or a command, is stored as given. A reference to the environment (explicit,
 * as `${NAME}`, or the provider's own variable in `ref` mode) is imported.
 */
function resolveApiKeySecretInput(provider: string, input: SecretInput, options?: ApiKeyStorageOptions): SecretInput {
  const coercedRef = coerceSecretRef(input);
  if (coercedRef) {
    return coercedRef.source === "env" ? importEnvironmentKey(provider, coercedRef.id) : coercedRef;
  }
  const normalized = normalizeSecretInput(input);
  const inlineEnvVar = parseEnvSecretRefName(normalized);
  if (inlineEnvVar) {
    return importEnvironmentKey(provider, inlineEnvVar);
  }
  if (options?.secretInputMode === "ref") {
    return importEnvironmentKey(provider, resolveProviderDefaultEnvVar(provider));
  }
  return normalized;
}

export function buildApiKeyCredential(
  provider: string,
  input: SecretInput,
  metadata?: Record<string, string>,
  options?: ApiKeyStorageOptions,
): {
  type: "api_key";
  provider: string;
  key?: string;
  keyRef?: SecretRef;
  metadata?: Record<string, string>;
} {
  const secretInput = resolveApiKeySecretInput(provider, input, options);
  if (typeof secretInput === "string") {
    return {
      type: "api_key",
      provider,
      key: secretInput,
      ...(metadata ? { metadata } : {}),
    };
  }
  return {
    type: "api_key",
    provider,
    keyRef: secretInput,
    ...(metadata ? { metadata } : {}),
  };
}

export function applyAuthProfileConfig(
  cfg: PlayerOneConfig,
  params: {
    profileId: string;
    provider: string;
    mode: "api_key" | "oauth" | "token";
    email?: string;
    preferProfileFirst?: boolean;
  },
): PlayerOneConfig {
  const normalizedProvider = normalizeProviderIdForAuth(params.provider);
  const profiles = {
    ...cfg.auth?.profiles,
    [params.profileId]: {
      provider: params.provider,
      mode: params.mode,
      ...(params.email ? { email: params.email } : {}),
    },
  };

  const configuredProviderProfiles = Object.entries(cfg.auth?.profiles ?? {})
    .filter(([, profile]) => normalizeProviderIdForAuth(profile.provider) === normalizedProvider)
    .map(([profileId, profile]) => ({ profileId, mode: profile.mode }));

  // Maintain `auth.order` when it already exists. Additionally, if we detect
  // mixed auth modes for the same provider, keep the newly selected profile first.
  const existingProviderOrder = cfg.auth?.order?.[params.provider];
  const preferProfileFirst = params.preferProfileFirst ?? true;
  const reorderedProviderOrder =
    existingProviderOrder && preferProfileFirst
      ? [params.profileId, ...existingProviderOrder.filter((profileId) => profileId !== params.profileId)]
      : existingProviderOrder;
  const hasMixedConfiguredModes = configuredProviderProfiles.some(
    ({ profileId, mode }) => profileId !== params.profileId && mode !== params.mode,
  );
  const derivedProviderOrder =
    existingProviderOrder === undefined && preferProfileFirst && hasMixedConfiguredModes
      ? [
          params.profileId,
          ...configuredProviderProfiles
            .map(({ profileId }) => profileId)
            .filter((profileId) => profileId !== params.profileId),
        ]
      : undefined;
  const order =
    existingProviderOrder !== undefined
      ? {
          ...cfg.auth?.order,
          [params.provider]: reorderedProviderOrder?.includes(params.profileId)
            ? reorderedProviderOrder
            : [...(reorderedProviderOrder ?? []), params.profileId],
        }
      : derivedProviderOrder
        ? {
            ...cfg.auth?.order,
            [params.provider]: derivedProviderOrder,
          }
        : cfg.auth?.order;
  return {
    ...cfg,
    auth: {
      ...cfg.auth,
      profiles,
      ...(order ? { order } : {}),
    },
  };
}

/** Resolve real path, returning null if the target doesn't exist. */
function safeRealpathSync(dir: string): string | null {
  try {
    return fs.realpathSync(path.resolve(dir));
  } catch {
    return null;
  }
}

function resolveSiblingAgentDirs(primaryAgentDir: string): string[] {
  const normalized = path.resolve(primaryAgentDir);
  const parentOfAgent = path.dirname(normalized);
  const candidateAgentsRoot = path.dirname(parentOfAgent);
  const looksLikeStandardLayout =
    path.basename(normalized) === "agent" && path.basename(candidateAgentsRoot) === "agents";

  const agentsRoot = looksLikeStandardLayout ? candidateAgentsRoot : path.join(resolveStateDir(), "agents");

  const entries = (() => {
    try {
      return fs.readdirSync(agentsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
  })();
  const discovered = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.join(agentsRoot, entry.name, "agent"));

  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of [normalized, ...discovered]) {
    const real = safeRealpathSync(dir);
    if (real && !seen.has(real)) {
      seen.add(real);
      result.push(real);
    }
  }
  return result;
}

export async function writeOAuthCredentials(
  provider: string,
  creds: OAuthCredentials,
  agentDir?: string,
  options?: WriteOAuthCredentialsOptions,
): Promise<string> {
  const email = typeof creds.email === "string" && creds.email.trim() ? creds.email.trim() : "default";
  const profileId = `${provider}:${email}`;
  const resolvedAgentDir = path.resolve(resolveAuthAgentDir(agentDir));
  const targetAgentDirs = options?.syncSiblingAgents ? resolveSiblingAgentDirs(resolvedAgentDir) : [resolvedAgentDir];

  const credential = {
    type: "oauth" as const,
    provider,
    ...creds,
  };

  const stored = await upsertOAuthAccountProfileVaultBacked({
    preferredProfileId: profileId,
    credential,
    agentDir: resolvedAgentDir,
  });
  const selectedProfileId = stored.profileId;

  if (options?.syncSiblingAgents) {
    const primaryReal = safeRealpathSync(resolvedAgentDir);
    for (const targetAgentDir of targetAgentDirs) {
      const targetReal = safeRealpathSync(targetAgentDir);
      if (targetReal && primaryReal && targetReal === primaryReal) {
        continue;
      }
      try {
        await upsertAuthProfileWithLock({
          profileId: selectedProfileId,
          credential: stored.credential, // secret-scan-ok
          agentDir: targetAgentDir,
        });
      } catch {
        // Best-effort: sibling sync failure must not block primary setup.
      }
    }
  }
  return selectedProfileId;
}

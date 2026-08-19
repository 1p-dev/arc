import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveAgentConfig } from "../agents/agent-scope.js";
import { loadAuthProfileStoreForSecretsRuntime } from "../agents/auth-profiles.js";
import { AUTH_STORE_VERSION } from "../agents/auth-profiles/constants.js";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import {
  resolveAuthProfileStoreIdentity,
  withAuthProfileStoreLock,
} from "../agents/auth-profiles/store.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { resolveStateDir, type OpenClawConfig } from "../config/config.js";
import type { ConfigWriteOptions } from "../config/io.js";
import type { SecretProviderConfig } from "../config/types.secrets.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveConfigDir, resolveUserPath } from "../utils.js";
import { iterateAuthProfileCredentials } from "./auth-profiles-scan.js";
import { createSecretsConfigIO } from "./config-io.js";
import { getSkippedExecRefStaticError } from "./exec-resolution-policy.js";
import { deletePathStrict, getPath, setPathCreateStrict } from "./path-utils.js";
import {
  type SecretsApplyPlan,
  type SecretsPlanTarget,
  normalizeSecretsPlanOptions,
  resolveValidatedPlanTarget,
} from "./plan.js";
import { listKnownSecretEnvVarNames } from "./provider-env-vars.js";
import { resolveSecretRefValue } from "./resolve.js";
import { prepareSecretsRuntimeSnapshot } from "./runtime.js";
import { assertExpectedResolvedSecretValue } from "./secret-value.js";
import { isNonEmptyString, isRecord, writeTextFileAtomic } from "./shared.js";
import {
  listAuthProfileStorePaths,
  listLegacyAuthJsonPaths,
  parseEnvAssignmentValue,
  readJsonObjectIfExists,
} from "./storage-scan.js";
import { createVaultResolverForSecretPath } from "./vault-resolution.js";

type FileSnapshot = {
  existed: boolean;
  content: string;
  mode: number;
};

type ApplyWrite = {
  path: string;
  content: string;
  mode: number;
};

type ProjectedState = {
  nextConfig: OpenClawConfig;
  configPath: string;
  configWriteOptions: ConfigWriteOptions;
  authStoreByPath: Map<string, Record<string, unknown>>;
  authStoreLockPaths: Set<string>;
  authJsonByPath: Map<string, Record<string, unknown>>;
  envRawByPath: Map<string, string>;
  changedFiles: Set<string>;
  warnings: string[];
  refsChecked: number;
  skippedExecRefs: number;
  resolvabilityComplete: boolean;
  environmentMigration?: SecretsApplyEnvironmentMigrationResult;
};

type ResolvedPlanTargetEntry = {
  target: SecretsPlanTarget;
  resolved: NonNullable<ReturnType<typeof resolveValidatedPlanTarget>>;
};

type ConfigTargetMutationResult = {
  resolvedTargets: ResolvedPlanTargetEntry[];
  scrubbedValues: Set<string>;
  providerTargets: Set<string>;
  configChanged: boolean;
  authStoreByPath: Map<string, Record<string, unknown>>;
};

type MutableAuthProfileStore = Record<string, unknown> & {
  profiles: Record<string, unknown>;
};

function readAuthStoreForMutation(authStorePath: string): MutableAuthProfileStore | undefined {
  try {
    fs.lstatSync(authStorePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new Error(
      `Cannot apply secrets plan: auth-profile store is present but unreadable or invalid: ${authStorePath}`,
      { cause: error },
    );
  }

  const result = readJsonObjectIfExists(authStorePath, { requireRegularFile: true });
  if (result.error || !result.value || !isRecord(result.value.profiles)) {
    throw new Error(
      `Cannot apply secrets plan: auth-profile store is present but unreadable or invalid: ${authStorePath}`,
    );
  }
  return result.value as MutableAuthProfileStore;
}

export type SecretsApplyResult = {
  mode: "dry-run" | "write";
  changed: boolean;
  changedFiles: string[];
  checks: {
    resolvability: boolean;
    resolvabilityComplete: boolean;
  };
  refsChecked: number;
  skippedExecRefs: number;
  warningCount: number;
  warnings: string[];
  environmentMigration?: SecretsApplyEnvironmentMigrationResult;
};

export type SecretsApplyEnvironmentMigrationEntry = {
  source: "process-env" | "config-env";
  name: string;
  value: string;
};

export type SecretsApplyEnvironmentMigrationResult = {
  configEnvRemoved: number;
  dotenvRemoved: number;
  externallyManagedNames: string[];
};

function planContainsExecReferences(plan: SecretsApplyPlan): boolean {
  if (plan.targets.some((target) => target.ref.source === "exec")) {
    return true;
  }
  return Object.values(plan.providerUpserts ?? {}).some((provider) => provider.source === "exec");
}

function resolveTarget(
  target: SecretsPlanTarget,
): NonNullable<ReturnType<typeof resolveValidatedPlanTarget>> {
  const resolved = resolveValidatedPlanTarget(target);
  if (!resolved) {
    throw new Error(`Invalid plan target path for ${target.type}: ${target.path}`);
  }
  return resolved;
}

export function scrubEnvRaw(
  raw: string,
  migratedValues: Set<string>,
  allowedEnvKeys: Set<string>,
): {
  nextRaw: string;
  removed: number;
} {
  if (migratedValues.size === 0 || allowedEnvKeys.size === 0) {
    return { nextRaw: raw, removed: 0 };
  }
  const lines = raw.split(/\r?\n/);
  const nextLines: string[] = [];
  let removed = 0;
  for (const line of lines) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      nextLines.push(line);
      continue;
    }
    const envKey = match[1] ?? "";
    if (!allowedEnvKeys.has(envKey)) {
      nextLines.push(line);
      continue;
    }
    const parsedValue = parseEnvAssignmentValue(match[2] ?? "");
    if (migratedValues.has(parsedValue)) {
      removed += 1;
      continue;
    }
    nextLines.push(line);
  }
  const hadTrailingNewline = raw.endsWith("\n");
  const joined = nextLines.join("\n");
  return {
    nextRaw:
      hadTrailingNewline || joined.length === 0
        ? `${joined}${joined.endsWith("\n") ? "" : "\n"}`
        : joined,
    removed,
  };
}

function applyOwnedEnvironmentMigration(params: {
  nextConfig: OpenClawConfig;
  entries: SecretsApplyEnvironmentMigrationEntry[];
  scrubbedValues: Set<string>;
  changedFiles: Set<string>;
  configPath: string;
}): Omit<SecretsApplyEnvironmentMigrationResult, "dotenvRemoved"> {
  let configEnvRemoved = 0;
  const externallyManagedNames = new Set<string>();
  for (const entry of params.entries) {
    const name = entry.name.trim();
    const value = entry.value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || !value) continue;
    params.scrubbedValues.add(value);
    if (entry.source === "process-env") {
      externallyManagedNames.add(name);
      continue;
    }
    const pathSegments = ["env", "vars", name];
    const current = getPath(params.nextConfig, pathSegments);
    if (typeof current !== "string" || current.trim() !== value) continue;
    if (deletePathStrict(params.nextConfig, pathSegments)) {
      configEnvRemoved += 1;
      params.changedFiles.add(params.configPath);
    }
  }
  return {
    configEnvRemoved,
    externallyManagedNames: [...externallyManagedNames].toSorted(),
  };
}

function applyProviderPlanMutations(params: {
  config: OpenClawConfig;
  upserts: Record<string, SecretProviderConfig> | undefined;
  deletes: string[] | undefined;
}): boolean {
  const currentProviders = isRecord(params.config.secrets?.providers)
    ? structuredClone(params.config.secrets?.providers)
    : {};
  let changed = false;

  for (const providerAlias of params.deletes ?? []) {
    if (!Object.prototype.hasOwnProperty.call(currentProviders, providerAlias)) {
      continue;
    }
    delete currentProviders[providerAlias];
    changed = true;
  }

  for (const [providerAlias, providerConfig] of Object.entries(params.upserts ?? {})) {
    const previous = currentProviders[providerAlias];
    if (isDeepStrictEqual(previous, providerConfig)) {
      continue;
    }
    currentProviders[providerAlias] = structuredClone(providerConfig);
    changed = true;
  }

  if (!changed) {
    return false;
  }

  params.config.secrets ??= {};
  if (Object.keys(currentProviders).length === 0) {
    if ("providers" in params.config.secrets) {
      delete params.config.secrets.providers;
    }
    return true;
  }
  params.config.secrets.providers = currentProviders;
  return true;
}

async function projectPlanState(params: {
  plan: SecretsApplyPlan;
  env: NodeJS.ProcessEnv;
  write: boolean;
  allowExecInDryRun: boolean;
  expectedSourceConfig?: OpenClawConfig;
  environmentMigration?: SecretsApplyEnvironmentMigrationEntry[];
  validate?: boolean;
}): Promise<ProjectedState> {
  const io = createSecretsConfigIO({ env: params.env });
  const { snapshot, writeOptions } = await io.readConfigFileSnapshotForWrite();
  if (!snapshot.valid) {
    throw new Error("Cannot apply secrets plan: config is invalid.");
  }

  if (params.expectedSourceConfig) {
    for (const target of params.plan.targets) {
      const resolved = resolveTarget(target);
      if (resolved.entry.configFile !== "openclaw.json") continue;
      const currentValue = getPath(snapshot.config, resolved.pathSegments);
      const expectedValue = getPath(params.expectedSourceConfig, resolved.pathSegments);
      const currentRef = resolved.refPathSegments
        ? getPath(snapshot.config, resolved.refPathSegments)
        : undefined;
      const expectedRef = resolved.refPathSegments
        ? getPath(params.expectedSourceConfig, resolved.refPathSegments)
        : undefined;
      if (
        !isDeepStrictEqual(currentValue, expectedValue) ||
        !isDeepStrictEqual(currentRef, expectedRef)
      ) {
        throw new Error(`Secrets apply source changed at ${target.path}; re-scan before cutover.`);
      }
    }
  }

  const options = normalizeSecretsPlanOptions(params.plan.options);
  const nextConfig = structuredClone(snapshot.config);
  const stateDir = resolveStateDir(params.env, os.homedir);
  const changedFiles = new Set<string>();
  const warnings: string[] = [];
  const configPath = resolveUserPath(snapshot.path);
  const authStoreLockPaths = new Set<string>();

  const providerConfigChanged = applyProviderPlanMutations({
    config: nextConfig,
    upserts: params.plan.providerUpserts,
    deletes: params.plan.providerDeletes,
  });
  if (providerConfigChanged) {
    changedFiles.add(configPath);
  }

  const targetMutations = applyConfigTargetMutations({
    planTargets: params.plan.targets,
    nextConfig,
    stateDir,
    authStoreByPath: new Map<string, Record<string, unknown>>(),
    authStoreLockPaths,
    changedFiles,
  });
  if (targetMutations.configChanged) {
    changedFiles.add(configPath);
  }

  const environmentMigrationBase = params.environmentMigration
    ? applyOwnedEnvironmentMigration({
        nextConfig,
        entries: params.environmentMigration,
        scrubbedValues: targetMutations.scrubbedValues,
        changedFiles,
        configPath,
      })
    : undefined;

  const authStoreByPath = scrubAuthStoresForProviderTargets({
    nextConfig,
    stateDir,
    providerTargets: targetMutations.providerTargets,
    scrubbedValues: targetMutations.scrubbedValues,
    authStoreByPath: targetMutations.authStoreByPath,
    authStoreLockPaths,
    changedFiles,
    warnings,
    enabled: options.scrubAuthProfilesForProviderTargets,
  });

  const authJsonByPath = scrubLegacyAuthJsonStores({
    stateDir,
    changedFiles,
    enabled: options.scrubLegacyAuthJson,
  });

  const envScrub = scrubEnvFiles({
    env: params.env,
    scrubbedValues: targetMutations.scrubbedValues,
    changedFiles,
    enabled: options.scrubEnv,
    allowedEnvKeys: params.environmentMigration?.map((entry) => entry.name),
  });

  const validation =
    params.validate === false
      ? { refsChecked: 0, skippedExecRefs: 0, resolvabilityComplete: true }
      : await validateProjectedSecretsState({
          env: params.env,
          nextConfig,
          resolvedTargets: targetMutations.resolvedTargets,
          authStoreByPath,
          write: params.write,
          allowExecInDryRun: params.allowExecInDryRun,
        });

  return {
    nextConfig,
    configPath,
    configWriteOptions: writeOptions,
    authStoreByPath,
    authStoreLockPaths,
    authJsonByPath,
    envRawByPath: envScrub.envRawByPath,
    changedFiles,
    warnings,
    refsChecked: validation.refsChecked,
    skippedExecRefs: validation.skippedExecRefs,
    resolvabilityComplete: validation.resolvabilityComplete,
    ...(environmentMigrationBase
      ? {
          environmentMigration: {
            ...environmentMigrationBase,
            dotenvRemoved: envScrub.removed,
          },
        }
      : {}),
  };
}

function applyConfigTargetMutations(params: {
  planTargets: SecretsPlanTarget[];
  nextConfig: OpenClawConfig;
  stateDir: string;
  authStoreByPath: Map<string, Record<string, unknown>>;
  authStoreLockPaths: Set<string>;
  changedFiles: Set<string>;
}): ConfigTargetMutationResult {
  const resolvedTargets = params.planTargets.map((target) => ({
    target,
    resolved: resolveTarget(target),
  }));
  const scrubbedValues = new Set<string>();
  const providerTargets = new Set<string>();
  let configChanged = false;

  for (const { target, resolved } of resolvedTargets) {
    if (resolved.entry.configFile === "auth-profiles.json") {
      const agentId = String(target.agentId ?? "").trim();
      if (!agentId) {
        throw new Error(`Missing required agentId for auth-profiles target ${target.path}.`);
      }
      const authStorePath = resolveAuthStorePathForAgent({
        nextConfig: params.nextConfig,
        stateDir: params.stateDir,
        agentId,
      });
      params.authStoreLockPaths.add(authStorePath);
      const authStoreChanged = applyAuthProfileTargetMutation({
        target,
        resolved,
        nextConfig: params.nextConfig,
        stateDir: params.stateDir,
        authStoreByPath: params.authStoreByPath,
        scrubbedValues,
      });
      if (authStoreChanged) {
        params.changedFiles.add(authStorePath);
      }
      continue;
    }

    const targetPathSegments = resolved.pathSegments;
    const usesSiblingRef = resolved.entry.secretShape === "sibling_ref"; // pragma: allowlist secret
    if (usesSiblingRef) {
      const previous = getPath(params.nextConfig, targetPathSegments);
      if (isNonEmptyString(previous)) {
        scrubbedValues.add(previous.trim());
      }
      const refPathSegments = resolved.refPathSegments;
      if (!refPathSegments) {
        throw new Error(`Missing sibling ref path for target ${target.type}.`);
      }
      const wroteRef = setPathCreateStrict(params.nextConfig, refPathSegments, target.ref);
      const deletedLegacy = deletePathStrict(params.nextConfig, targetPathSegments);
      if (wroteRef || deletedLegacy) {
        configChanged = true;
      }
      continue;
    }

    const previous = getPath(params.nextConfig, targetPathSegments);
    if (isNonEmptyString(previous)) {
      scrubbedValues.add(previous.trim());
    }
    const wroteRef = setPathCreateStrict(params.nextConfig, targetPathSegments, target.ref);
    if (wroteRef) {
      configChanged = true;
    }
    if (resolved.entry.trackProviderShadowing && resolved.providerId) {
      providerTargets.add(normalizeProviderId(resolved.providerId));
    }
  }

  return {
    resolvedTargets,
    scrubbedValues,
    providerTargets,
    configChanged,
    authStoreByPath: params.authStoreByPath,
  };
}

function scrubAuthStoresForProviderTargets(params: {
  nextConfig: OpenClawConfig;
  stateDir: string;
  providerTargets: Set<string>;
  scrubbedValues: Set<string>;
  authStoreByPath: Map<string, Record<string, unknown>>;
  authStoreLockPaths: Set<string>;
  changedFiles: Set<string>;
  warnings: string[];
  enabled: boolean;
}): Map<string, Record<string, unknown>> {
  if (!params.enabled || params.providerTargets.size === 0) {
    return params.authStoreByPath;
  }

  const authStorePaths = new Set(
    listAuthProfileStorePaths(params.nextConfig, params.stateDir).map((candidate) =>
      resolveUserPath(resolveAuthStorePath(path.dirname(resolveUserPath(candidate)))),
    ),
  );
  for (const authStorePath of authStorePaths) {
    params.authStoreLockPaths.add(authStorePath);
    const existing = params.authStoreByPath.get(authStorePath);
    const parsed = existing ?? readAuthStoreForMutation(authStorePath);
    if (!parsed) {
      continue;
    }
    const nextStore = structuredClone(parsed) as Record<string, unknown> & {
      profiles: Record<string, unknown>;
    };
    let mutated = false;
    for (const profile of iterateAuthProfileCredentials(nextStore.profiles)) {
      const provider = normalizeProviderId(profile.provider);
      if (!params.providerTargets.has(provider)) {
        continue;
      }
      if (profile.kind === "api_key" || profile.kind === "token") {
        if (isNonEmptyString(profile.value)) {
          params.scrubbedValues.add(profile.value.trim());
        }
        if (profile.valueField in profile.profile) {
          delete profile.profile[profile.valueField];
          mutated = true;
        }
        if (profile.refField in profile.profile) {
          delete profile.profile[profile.refField];
          mutated = true;
        }
        continue;
      }
      if (profile.kind === "oauth" && (profile.hasAccess || profile.hasRefresh)) {
        params.warnings.push(
          `Provider "${provider}" has OAuth credentials in ${authStorePath}; the dedicated vault OAuth cutover handles them, so static SecretRef apply left them unchanged.`,
        );
      }
    }
    if (mutated) {
      params.authStoreByPath.set(authStorePath, nextStore);
      params.changedFiles.add(authStorePath);
    }
  }

  return params.authStoreByPath;
}

function ensureMutableAuthStore(
  store: Record<string, unknown> | undefined,
): MutableAuthProfileStore {
  const next: Record<string, unknown> = store ? structuredClone(store) : {};
  if (!isRecord(next.profiles)) {
    next.profiles = {};
  }
  if (typeof next.version !== "number" || !Number.isFinite(next.version)) {
    next.version = AUTH_STORE_VERSION;
  }
  return next as MutableAuthProfileStore;
}

function resolveAuthStoreForTarget(params: {
  target: SecretsPlanTarget;
  nextConfig: OpenClawConfig;
  stateDir: string;
  authStoreByPath: Map<string, Record<string, unknown>>;
}): { path: string; store: MutableAuthProfileStore } {
  const agentId = String(params.target.agentId ?? "").trim();
  if (!agentId) {
    throw new Error(`Missing required agentId for auth-profiles target ${params.target.path}.`);
  }
  const authStorePath = resolveAuthStorePathForAgent({
    nextConfig: params.nextConfig,
    stateDir: params.stateDir,
    agentId,
  });
  const existing = params.authStoreByPath.get(authStorePath);
  const loaded = existing ?? readAuthStoreForMutation(authStorePath);
  const store = ensureMutableAuthStore(loaded);
  params.authStoreByPath.set(authStorePath, store);
  return { path: authStorePath, store };
}

function asConfigPathRoot(store: MutableAuthProfileStore): OpenClawConfig {
  return store as unknown as OpenClawConfig;
}

function resolveAuthStorePathForAgent(params: {
  nextConfig: OpenClawConfig;
  stateDir: string;
  agentId: string;
}): string {
  const normalizedAgentId = normalizeAgentId(params.agentId);
  const configuredAgentDir = resolveAgentConfig(
    params.nextConfig,
    normalizedAgentId,
  )?.agentDir?.trim();
  if (configuredAgentDir) {
    return resolveUserPath(resolveAuthStorePath(configuredAgentDir));
  }
  // Route through the resolveAuthStorePath seam (not a hand-built path) so the
  // single-store flag (OPENCLAW_AUTH_SINGLE_STORE) covers secret materialisation
  // too. With the flag off this is byte-for-byte the same per-agent path as
  // before; with it on it resolves the one canonical store like every other
  // reader/writer.
  const agentDir = path.join(
    resolveUserPath(params.stateDir),
    "agents",
    normalizedAgentId,
    "agent",
  );
  return resolveUserPath(resolveAuthStorePath(agentDir));
}

function ensureAuthProfileContainer(params: {
  target: SecretsPlanTarget;
  resolved: ResolvedPlanTargetEntry["resolved"];
  store: MutableAuthProfileStore;
}): boolean {
  let changed = false;
  const profilePathSegments = params.resolved.pathSegments.slice(0, 2);
  const profileId = profilePathSegments[1];
  if (!profileId) {
    throw new Error(`Invalid auth profile target path: ${params.target.path}`);
  }
  const current = getPath(params.store, profilePathSegments);
  const expectedType = params.resolved.entry.authProfileType;
  if (isRecord(current)) {
    if (expectedType && typeof current.type === "string" && current.type !== expectedType) {
      throw new Error(
        `Auth profile "${profileId}" type mismatch for ${params.target.path}: expected "${expectedType}", got "${current.type}".`,
      );
    }
    if (
      !isNonEmptyString(current.provider) &&
      isNonEmptyString(params.target.authProfileProvider)
    ) {
      const wroteProvider = setPathCreateStrict(
        asConfigPathRoot(params.store),
        [...profilePathSegments, "provider"],
        params.target.authProfileProvider,
      );
      changed = changed || wroteProvider;
    }
    return changed;
  }
  if (!expectedType) {
    throw new Error(
      `Auth profile target ${params.target.path} is missing auth profile type metadata.`,
    );
  }
  const provider = String(params.target.authProfileProvider ?? "").trim();
  if (!provider) {
    throw new Error(
      `Cannot create auth profile "${profileId}" for ${params.target.path} without authProfileProvider.`,
    );
  }
  const wroteProfile = setPathCreateStrict(asConfigPathRoot(params.store), profilePathSegments, {
    type: expectedType,
    provider,
  });
  changed = changed || wroteProfile;
  return changed;
}

function applyAuthProfileTargetMutation(params: {
  target: SecretsPlanTarget;
  resolved: ResolvedPlanTargetEntry["resolved"];
  nextConfig: OpenClawConfig;
  stateDir: string;
  authStoreByPath: Map<string, Record<string, unknown>>;
  scrubbedValues: Set<string>;
}): boolean {
  if (params.resolved.entry.configFile !== "auth-profiles.json") {
    return false;
  }
  const { store } = resolveAuthStoreForTarget({
    target: params.target,
    nextConfig: params.nextConfig,
    stateDir: params.stateDir,
    authStoreByPath: params.authStoreByPath,
  });
  let changed = ensureAuthProfileContainer({
    target: params.target,
    resolved: params.resolved,
    store,
  });
  const targetPathSegments = params.resolved.pathSegments;
  const usesSiblingRef = params.resolved.entry.secretShape === "sibling_ref"; // pragma: allowlist secret
  if (usesSiblingRef) {
    const previous = getPath(store, targetPathSegments);
    if (isNonEmptyString(previous)) {
      params.scrubbedValues.add(previous.trim());
    }
    const refPathSegments = params.resolved.refPathSegments;
    if (!refPathSegments) {
      throw new Error(`Missing sibling ref path for auth-profiles target ${params.target.path}.`);
    }
    const wroteRef = setPathCreateStrict(
      asConfigPathRoot(store),
      refPathSegments,
      params.target.ref,
    );
    const deletedPlaintext = deletePathStrict(asConfigPathRoot(store), targetPathSegments);
    changed = changed || wroteRef || deletedPlaintext;
    return changed;
  }
  const previous = getPath(store, targetPathSegments);
  if (isNonEmptyString(previous)) {
    params.scrubbedValues.add(previous.trim());
  }
  const wroteRef = setPathCreateStrict(
    asConfigPathRoot(store),
    targetPathSegments,
    params.target.ref,
  );
  changed = changed || wroteRef;
  return changed;
}

function scrubLegacyAuthJsonStores(params: {
  stateDir: string;
  changedFiles: Set<string>;
  enabled: boolean;
}): Map<string, Record<string, unknown>> {
  const authJsonByPath = new Map<string, Record<string, unknown>>();
  if (!params.enabled) {
    return authJsonByPath;
  }
  for (const authJsonPath of listLegacyAuthJsonPaths(params.stateDir)) {
    const parsedResult = readJsonObjectIfExists(authJsonPath);
    const parsed = parsedResult.value;
    if (!parsed) {
      continue;
    }
    let mutated = false;
    const nextParsed = structuredClone(parsed);
    for (const [providerId, value] of Object.entries(nextParsed)) {
      if (!isRecord(value)) {
        continue;
      }
      if (value.type === "api_key" && isNonEmptyString(value.key)) {
        delete nextParsed[providerId];
        mutated = true;
      }
    }
    if (mutated) {
      authJsonByPath.set(authJsonPath, nextParsed);
      params.changedFiles.add(authJsonPath);
    }
  }
  return authJsonByPath;
}

function scrubEnvFiles(params: {
  env: NodeJS.ProcessEnv;
  scrubbedValues: Set<string>;
  changedFiles: Set<string>;
  enabled: boolean;
  allowedEnvKeys?: Iterable<string>;
}): { envRawByPath: Map<string, string>; removed: number } {
  const envRawByPath = new Map<string, string>();
  if (!params.enabled || params.scrubbedValues.size === 0) {
    return { envRawByPath, removed: 0 };
  }
  const envPath = path.join(resolveConfigDir(params.env, os.homedir), ".env");
  if (!fs.existsSync(envPath)) {
    return { envRawByPath, removed: 0 };
  }
  const current = fs.readFileSync(envPath, "utf8");
  const scrubbed = scrubEnvRaw(
    current,
    params.scrubbedValues,
    new Set([...listKnownSecretEnvVarNames(), ...(params.allowedEnvKeys ?? [])]),
  );
  if (scrubbed.removed > 0 && scrubbed.nextRaw !== current) {
    envRawByPath.set(envPath, scrubbed.nextRaw);
    params.changedFiles.add(envPath);
  }
  return { envRawByPath, removed: scrubbed.removed };
}

async function validateProjectedSecretsState(params: {
  env: NodeJS.ProcessEnv;
  nextConfig: OpenClawConfig;
  resolvedTargets: ResolvedPlanTargetEntry[];
  authStoreByPath: Map<string, Record<string, unknown>>;
  write: boolean;
  allowExecInDryRun: boolean;
}): Promise<{ refsChecked: number; skippedExecRefs: number; resolvabilityComplete: boolean }> {
  const cache = {};
  let refsChecked = 0;
  let skippedExecRefs = 0;
  for (const { target, resolved: resolvedTarget } of params.resolvedTargets) {
    if (!params.write && target.ref.source === "exec" && !params.allowExecInDryRun) {
      skippedExecRefs += 1;
      const staticError = getSkippedExecRefStaticError({
        ref: target.ref,
        config: params.nextConfig,
      });
      if (staticError) {
        throw new Error(staticError);
      }
      continue;
    }
    const resolved = await resolveSecretRefValue(target.ref, {
      config: params.nextConfig,
      env: params.env,
      cache,
      vaultResolver: createVaultResolverForSecretPath({
        path: target.path,
        consumer: target.authProfileProvider
          ? `provider:${target.authProfileProvider}`
          : target.providerId
            ? `provider:${target.providerId}`
            : undefined,
      }),
    });
    refsChecked += 1;
    assertExpectedResolvedSecretValue({
      value: resolved,
      expected: resolvedTarget.entry.expectedResolvedValue,
      errorMessage:
        resolvedTarget.entry.expectedResolvedValue === "string"
          ? `Ref ${target.ref.source}:${target.ref.provider}:${target.ref.id} is not a non-empty string.`
          : `Ref ${target.ref.source}:${target.ref.provider}:${target.ref.id} is not string/object.`,
    });
  }

  const authStoreLookup = new Map<string, Record<string, unknown>>();
  for (const [authStorePath, store] of params.authStoreByPath.entries()) {
    authStoreLookup.set(resolveUserPath(authStorePath), store);
  }
  if (params.write || params.allowExecInDryRun) {
    await prepareSecretsRuntimeSnapshot({
      config: params.nextConfig,
      env: params.env,
      loadAuthStore: (agentDir?: string) => {
        const storePath = resolveUserPath(resolveAuthStorePath(agentDir));
        const override = authStoreLookup.get(storePath);
        if (override) {
          return structuredClone(override) as unknown as ReturnType<
            typeof loadAuthProfileStoreForSecretsRuntime
          >;
        }
        return loadAuthProfileStoreForSecretsRuntime(agentDir);
      },
    });
  }
  return {
    refsChecked,
    skippedExecRefs,
    // Dry-run without exec consent intentionally skips full runtime preflight.
    resolvabilityComplete: params.write || params.allowExecInDryRun || skippedExecRefs === 0,
  };
}

function captureFileSnapshot(pathname: string): FileSnapshot {
  if (!fs.existsSync(pathname)) {
    return { existed: false, content: "", mode: 0o600 };
  }
  const stat = fs.statSync(pathname);
  return {
    existed: true,
    content: fs.readFileSync(pathname, "utf8"),
    mode: stat.mode & 0o777,
  };
}

function restoreFileSnapshot(pathname: string, snapshot: FileSnapshot): void {
  if (!snapshot.existed) {
    if (fs.existsSync(pathname)) {
      fs.rmSync(pathname, { force: true });
    }
    return;
  }
  writeTextFileAtomic(pathname, snapshot.content, snapshot.mode || 0o600);
}

function toJsonWrite(pathname: string, value: Record<string, unknown>): ApplyWrite {
  return {
    path: pathname,
    content: `${JSON.stringify(value, null, 2)}\n`,
    mode: 0o600,
  };
}

type AuthStoreLockTarget = {
  agentDir: string;
  identity: string;
};

function resolveAuthStoreLockTargets(paths: Iterable<string>): AuthStoreLockTarget[] {
  const byIdentity = new Map<string, AuthStoreLockTarget>();
  for (const pathname of paths) {
    const agentDir = path.dirname(resolveUserPath(pathname));
    const identity = resolveAuthProfileStoreIdentity(agentDir);
    if (!byIdentity.has(identity)) {
      byIdentity.set(identity, { agentDir, identity });
    }
  }
  return [...byIdentity.values()].toSorted((a, b) => a.identity.localeCompare(b.identity));
}

async function withAuthStoreLocks<T>(
  targets: AuthStoreLockTarget[],
  task: () => Promise<T>,
  index = 0,
): Promise<T> {
  const target = targets[index];
  if (!target) {
    return await task();
  }
  return await withAuthProfileStoreLock({
    agentDir: target.agentDir,
    task: async () => await withAuthStoreLocks(targets, task, index + 1),
  });
}

function assertAuthStorePathsAreLocked(
  projected: ProjectedState,
  lockedIdentities: ReadonlySet<string>,
): void {
  const requiredPaths = new Set([
    ...projected.authStoreLockPaths,
    ...projected.authStoreByPath.keys(),
  ]);
  const unlocked = resolveAuthStoreLockTargets(requiredPaths).filter(
    (target) => !lockedIdentities.has(target.identity),
  );
  if (unlocked.length === 0) {
    return;
  }
  throw new Error(
    "Cannot apply secrets plan: auth-profile store targets changed while locks were being acquired; re-run the command.",
  );
}

function buildApplyResult(
  projected: ProjectedState,
  mode: SecretsApplyResult["mode"],
): SecretsApplyResult {
  const changedFiles = [...projected.changedFiles].toSorted();
  return {
    mode,
    changed: changedFiles.length > 0,
    changedFiles,
    checks: {
      resolvability: true,
      resolvabilityComplete: projected.resolvabilityComplete,
    },
    refsChecked: projected.refsChecked,
    skippedExecRefs: mode === "write" ? 0 : projected.skippedExecRefs,
    warningCount: projected.warnings.length,
    warnings: projected.warnings,
    ...(projected.environmentMigration
      ? { environmentMigration: projected.environmentMigration }
      : {}),
  };
}

async function commitProjectedState(params: {
  projected: ProjectedState;
  env: NodeJS.ProcessEnv;
}): Promise<SecretsApplyResult> {
  const { projected } = params;
  if (projected.changedFiles.size === 0) {
    return buildApplyResult(projected, "write");
  }

  const io = createSecretsConfigIO({ env: params.env });
  const snapshots = new Map<string, FileSnapshot>();
  const capture = (pathname: string) => {
    if (!snapshots.has(pathname)) {
      snapshots.set(pathname, captureFileSnapshot(pathname));
    }
  };

  capture(projected.configPath);
  const writes: ApplyWrite[] = [];
  for (const [pathname, value] of projected.authStoreByPath.entries()) {
    if (!projected.changedFiles.has(pathname)) {
      continue;
    }
    capture(pathname);
    writes.push(toJsonWrite(pathname, value));
  }
  for (const [pathname, value] of projected.authJsonByPath.entries()) {
    capture(pathname);
    writes.push(toJsonWrite(pathname, value));
  }
  for (const [pathname, raw] of projected.envRawByPath.entries()) {
    capture(pathname);
    writes.push({
      path: pathname,
      content: raw,
      mode: 0o600,
    });
  }

  try {
    await io.writeConfigFile(projected.nextConfig, projected.configWriteOptions);
    for (const write of writes) {
      writeTextFileAtomic(write.path, write.content, write.mode);
    }
  } catch (err) {
    for (const [pathname, snapshot] of snapshots.entries()) {
      try {
        restoreFileSnapshot(pathname, snapshot);
      } catch {
        // Best effort only; preserve original error.
      }
    }
    throw new Error(`Secrets apply failed: ${String(err)}`, { cause: err });
  }

  return buildApplyResult(projected, "write");
}

export async function runSecretsApply(params: {
  plan: SecretsApplyPlan;
  env?: NodeJS.ProcessEnv;
  write?: boolean;
  allowExec?: boolean;
  expectedSourceConfig?: OpenClawConfig;
  environmentMigration?: SecretsApplyEnvironmentMigrationEntry[];
}): Promise<SecretsApplyResult> {
  const env = params.env ?? process.env;
  const write = params.write === true;
  const allowExec = Boolean(params.allowExec);
  if (write && planContainsExecReferences(params.plan) && !allowExec) {
    throw new Error("Plan contains exec SecretRefs/providers. Re-run with --allow-exec.");
  }
  const allowExecInDryRun = write ? true : allowExec;
  if (!write) {
    const projected = await projectPlanState({
      plan: params.plan,
      env,
      write,
      allowExecInDryRun,
      expectedSourceConfig: params.expectedSourceConfig,
      environmentMigration: params.environmentMigration,
    });
    return buildApplyResult(projected, "dry-run");
  }

  // First pass is discovery only: identify every auth store this plan can touch
  // without resolving refs or mutating files. The second pass happens from fresh
  // disk state while those stores are locked, so it rebases around token rotation.
  const discovered = await projectPlanState({
    plan: params.plan,
    env,
    write,
    allowExecInDryRun,
    expectedSourceConfig: params.expectedSourceConfig,
    environmentMigration: params.environmentMigration,
    validate: false,
  });
  const lockTargets = resolveAuthStoreLockTargets(discovered.authStoreLockPaths);
  if (lockTargets.length === 0) {
    const projected = await projectPlanState({
      plan: params.plan,
      env,
      write,
      allowExecInDryRun,
      expectedSourceConfig: params.expectedSourceConfig,
      environmentMigration: params.environmentMigration,
    });
    return await commitProjectedState({ projected, env });
  }

  const lockedIdentities = new Set(lockTargets.map((target) => target.identity));
  return await withAuthStoreLocks(lockTargets, async () => {
    const projected = await projectPlanState({
      plan: params.plan,
      env,
      write,
      allowExecInDryRun,
      expectedSourceConfig: params.expectedSourceConfig,
      environmentMigration: params.environmentMigration,
    });
    assertAuthStorePathsAreLocked(projected, lockedIdentities);
    // Commit and rollback both finish before withAuthStoreLocks releases. A
    // queued refresh therefore observes either the committed state or the
    // restored state, never a stale snapshot written after its credential.
    return await commitProjectedState({ projected, env });
  });
}

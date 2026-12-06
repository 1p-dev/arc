import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { listAgentIds, resolveAgentDir } from "../agents/agent-scope.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForSecretsRuntime,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles.js";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import { bindRouterCredentialsOfStore } from "../agents/providers/router-credential-binding.js";
import { composeAgentsListFromFiles } from "../config/agent-files.js";
import {
  clearRuntimeConfigSnapshot,
  inheritConfigSourceLineage,
  setRuntimeConfigSnapshotRefreshHandler,
  setRuntimeConfigSnapshot,
  type PlayerOneConfig,
} from "../config/config.js";
import { configLogger } from "../config/io.js";
import { coreBootMark } from "../gateway/core-boot-trace.js";
import { resolveUserPath } from "../utils.js";
import { collectCommandSecretAssignmentsFromSnapshot, type CommandSecretAssignment } from "./command-config.js";
import { describeSafeSecretResolutionError, resolveSecretRefValue, type VaultSecretRefResolver } from "./resolve.js";
import { collectAuthStoreAssignments } from "./runtime-auth-collectors.js";
import { collectConfigAssignments } from "./runtime-config-collectors.js";
import {
  createResolverContext,
  isNativePlayerOneVaultRef,
  pushWarning,
  type SecretResolverWarning,
} from "./runtime-shared.js";
import { resolveRuntimeWebTools, type RuntimeWebToolsMetadata } from "./runtime-web-tools.js";
import { assertExpectedResolvedSecretValue } from "./secret-value.js";
import { createVaultResolverForSecretPath, vaultConsumerForSecretPath } from "./vault-resolution.js";

export type { SecretResolverWarning } from "./runtime-shared.js";

export type PreparedSecretsRuntimeSnapshot = {
  sourceConfig: PlayerOneConfig;
  config: PlayerOneConfig;
  authStores: Array<{ agentDir: string; store: AuthProfileStore }>;
  warnings: SecretResolverWarning[];
  webTools: RuntimeWebToolsMetadata;
};

export type SecretsRuntimeConfigRefreshParams = {
  previousSourceConfig: PlayerOneConfig;
  sourceConfig: PlayerOneConfig;
};

export type SecretsRuntimeConfigRefreshHandler = (
  params: SecretsRuntimeConfigRefreshParams,
) => boolean | Promise<boolean>;

type SecretsRuntimeRefreshContext = {
  env: Record<string, string | undefined>;
  explicitAgentDirs: string[] | null;
  loadAuthStore: (agentDir?: string) => AuthProfileStore;
};

const RUNTIME_PATH_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "PLAYER_ONE_TEST_FAST",
] as const;

let activeSnapshot: PreparedSecretsRuntimeSnapshot | null = null;
let activeRefreshContext: SecretsRuntimeRefreshContext | null = null;
let activeConfigRefreshHandler: SecretsRuntimeConfigRefreshHandler | null = null;
const preparedSnapshotRefreshContext = new WeakMap<PreparedSecretsRuntimeSnapshot, SecretsRuntimeRefreshContext>();

function cloneSnapshot(snapshot: PreparedSecretsRuntimeSnapshot): PreparedSecretsRuntimeSnapshot {
  const cloned = {
    sourceConfig: structuredClone(snapshot.sourceConfig),
    config: structuredClone(snapshot.config),
    authStores: snapshot.authStores.map((entry) => ({
      agentDir: entry.agentDir,
      store: structuredClone(entry.store),
    })),
    warnings: snapshot.warnings.map((warning) => ({ ...warning })),
    webTools: structuredClone(snapshot.webTools),
  };
  inheritConfigSourceLineage(snapshot.sourceConfig, cloned.sourceConfig, cloned.config);
  return cloned;
}

function cloneRefreshContext(context: SecretsRuntimeRefreshContext): SecretsRuntimeRefreshContext {
  return {
    env: { ...context.env },
    explicitAgentDirs: context.explicitAgentDirs ? [...context.explicitAgentDirs] : null,
    loadAuthStore: context.loadAuthStore,
  };
}

function clearActiveSecretsRuntimeState(): void {
  activeSnapshot = null;
  activeRefreshContext = null;
  activeConfigRefreshHandler = null;
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearRuntimeAuthProfileStoreSnapshots();
}

function collectCandidateAgentDirs(config: PlayerOneConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = new Set<string>();
  dirs.add(resolveUserPath(resolvePlayerOneCodingAgentDir(env), env));
  for (const agentId of listAgentIds(config)) {
    dirs.add(resolveUserPath(resolveAgentDir(config, agentId, env), env));
  }
  return [...dirs];
}

function resolveRefreshAgentDirs(config: PlayerOneConfig, context: SecretsRuntimeRefreshContext): string[] {
  const configDerived = collectCandidateAgentDirs(config, context.env);
  if (!context.explicitAgentDirs || context.explicitAgentDirs.length === 0) {
    return configDerived;
  }
  return [...new Set([...context.explicitAgentDirs, ...configDerived])];
}

function mergeSecretsRuntimeEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const merged = { ...(env ?? process.env) } as Record<string, string | undefined>;
  for (const key of RUNTIME_PATH_ENV_KEYS) {
    if (merged[key] !== undefined) {
      continue;
    }
    const processValue = process.env[key];
    if (processValue !== undefined) {
      merged[key] = processValue;
    }
  }
  return merged;
}

/**
 * One preparation resolves each vault item once per consumer. Every agent's
 * auth store names the same provider items, and each resolution decrypts the
 * item and writes a vault audit row synchronously: on mai (2026-10-03) one
 * config refresh resolved 17 items 285 times, seven providers once for each of
 * 39 agent stores at about 1.2 ms each, which was most of the 330 ms and 570 ms
 * event-loop blocks every config write caused (one refresh after the write,
 * one more on reload). Within one preparation the answer cannot differ: an
 * integration use is authorised by the item's grants for its consumer, and the
 * audit row records the consumer, not the path that asked.
 */
const vaultUsesByContext = new WeakMap<ReturnType<typeof createResolverContext>, Map<string, Promise<unknown>>>();

function vaultResolverForAssignment(
  context: ReturnType<typeof createResolverContext>,
  assignment: import("./runtime-shared.js").SecretAssignment,
): VaultSecretRefResolver {
  const consumer = assignment.vaultConsumer?.trim() || vaultConsumerForSecretPath(assignment.path);
  const resolve = createVaultResolverForSecretPath({ path: assignment.path, consumer });
  return (ref) => {
    let uses = vaultUsesByContext.get(context);
    if (!uses) {
      uses = new Map();
      vaultUsesByContext.set(context, uses);
    }
    const key = `${consumer}\u0000${ref.source}:${ref.provider}:${ref.id}`;
    let use = uses.get(key);
    if (!use) {
      use = resolve(ref);
      uses.set(key, use);
    }
    return use;
  };
}

async function resolveAssignmentOrDisable(params: {
  assignment: import("./runtime-shared.js").SecretAssignment;
  sourceConfig: PlayerOneConfig;
  context: ReturnType<typeof createResolverContext>;
}): Promise<void> {
  const { assignment, sourceConfig, context } = params;
  try {
    const value = await resolveSecretRefValue(assignment.ref, {
      config: sourceConfig,
      env: context.env,
      cache: context.cache,
      vaultResolver: vaultResolverForAssignment(context, assignment),
    });
    assertExpectedResolvedSecretValue({
      value,
      expected: assignment.expected,
      errorMessage:
        assignment.expected === "string"
          ? `${assignment.path} resolved to a non-string or empty value.`
          : `${assignment.path} resolved to an unsupported value type.`,
    });
    assignment.apply(value);
  } catch (error) {
    const warningPath = assignment.warningPath ?? assignment.path;
    assignment.disable?.();
    if (!assignment.disable) {
      assignment.apply(undefined);
    }
    const nativeVaultRef = isNativePlayerOneVaultRef(assignment.ref);
    const modelProvider = assignment.path.startsWith("models.providers.");
    const channel = assignment.path.startsWith("channels.");
    const code = nativeVaultRef
      ? "NATIVE_VAULT_REF_UNRESOLVED_DISABLED"
      : modelProvider
        ? "MODEL_PROVIDER_SECRET_UNRESOLVED_DISABLED"
        : channel
          ? "CHANNEL_SECRET_UNRESOLVED_DISABLED"
          : "SECRET_UNRESOLVED_DISABLED";
    const consumer = modelProvider ? "model-provider" : channel ? "channel" : "runtime consumer";
    const safeDetail = describeSafeSecretResolutionError(error);
    pushWarning(context, {
      code,
      path: warningPath,
      message: nativeVaultRef
        ? `${warningPath}: native Vault item is unavailable; this runtime consumer is disabled until the item is restored.`
        : `${warningPath}: credential is unavailable; this ${consumer} is disabled until the credential is restored.${safeDetail ? ` ${safeDetail}` : ""}`,
    });
  }
}

// The first preflight of a process is the boot's; the marks inside it split
// what was one 14 s span on mai (auth stores, assignments, web tools). Later
// calls are reloads and stay quiet.
let firstPreflightMarked = false;

export async function prepareSecretsRuntimeSnapshot(params: {
  config: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
  agentDirs?: string[];
  loadAuthStore?: (agentDir?: string) => AuthProfileStore;
}): Promise<PreparedSecretsRuntimeSnapshot> {
  const markBoot = !firstPreflightMarked;
  firstPreflightMarked = true;
  const mark = (phase: string) => {
    if (markBoot) {
      coreBootMark(phase);
    }
  };
  const runtimeEnv = mergeSecretsRuntimeEnv(params.env);
  const sourceConfig = structuredClone(params.config);
  // Compose per-agent files into the RESOLVED side before anything derives
  // from it (agent-dir enumeration for auth stores, the runtime snapshot).
  // The SOURCE side stays at the on-disk shape -- write merge-patches project
  // against it. No-op when PLAYER_ONE_AGENT_FILES is off or no files exist.
  const resolvedConfig = composeAgentsListFromFiles(structuredClone(params.config), {
    logger: configLogger,
  });
  inheritConfigSourceLineage(params.config, sourceConfig, resolvedConfig);
  const context = createResolverContext({
    sourceConfig,
    env: runtimeEnv,
  });

  collectConfigAssignments({
    config: resolvedConfig,
    context,
  });

  const loadAuthStore = params.loadAuthStore ?? loadAuthProfileStoreForSecretsRuntime;
  const candidateDirs = params.agentDirs?.length
    ? [...new Set(params.agentDirs.map((entry) => resolveUserPath(entry, runtimeEnv)))]
    : collectCandidateAgentDirs(resolvedConfig, runtimeEnv);

  const authStores: Array<{ agentDir: string; store: AuthProfileStore }> = [];
  // The runtime's own loader answers the same for every agent dir that resolves to one store file, and under single
  // store that is every dir: read each file once, not once per configured agent (whole-scan audit, row 21). A loader
  // a caller hands in is asked per dir, as it always was.
  const loadedByStorePath = new Map<string, AuthProfileStore>();
  const loadOnce = (agentDir: string): AuthProfileStore => {
    if (loadAuthStore !== loadAuthProfileStoreForSecretsRuntime) {
      return loadAuthStore(agentDir);
    }
    const storePath = resolveAuthStorePath(agentDir);
    let loaded = loadedByStorePath.get(storePath);
    if (!loaded) {
      loaded = loadAuthStore(agentDir);
      loadedByStorePath.set(storePath, loaded);
    }
    return loaded;
  };
  for (const agentDir of candidateDirs) {
    // Each dir still gets its own copy: resolving its assignments writes into it.
    const store = structuredClone(loadOnce(agentDir));
    collectAuthStoreAssignments({
      store,
      context,
      agentDir,
    });
    authStores.push({ agentDir, store });
  }
  mark(`secrets:auth-stores(${candidateDirs.length})`);

  // Every configured credential resolves independently. A missing or unreadable
  // credential disables only its runtime consumer and must never brick boot.
  for (const assignment of context.assignments) {
    await resolveAssignmentOrDisable({ assignment, sourceConfig, context });
  }
  mark(`secrets:assignments(${context.assignments.length})`);

  const snapshot = {
    sourceConfig,
    config: resolvedConfig,
    authStores,
    warnings: context.warnings,
    webTools: await resolveRuntimeWebTools({
      sourceConfig,
      resolvedConfig,
      context,
    }),
  };
  mark("secrets:web-tools");
  preparedSnapshotRefreshContext.set(snapshot, {
    env: runtimeEnv,
    explicitAgentDirs: params.agentDirs?.length ? [...candidateDirs] : null,
    loadAuthStore,
  });
  return snapshot;
}

export function setSecretsRuntimeConfigRefreshHandler(handler: SecretsRuntimeConfigRefreshHandler | null): void {
  activeConfigRefreshHandler = handler;
}

export function activateSecretsRuntimeSnapshot(snapshot: PreparedSecretsRuntimeSnapshot): void {
  const next = cloneSnapshot(snapshot);
  const refreshContext =
    preparedSnapshotRefreshContext.get(snapshot) ??
    activeRefreshContext ??
    ({
      env: { ...process.env } as Record<string, string | undefined>,
      explicitAgentDirs: null,
      loadAuthStore: loadAuthProfileStoreForSecretsRuntime,
    } satisfies SecretsRuntimeRefreshContext);
  setRuntimeConfigSnapshot(next.config, next.sourceConfig);
  replaceRuntimeAuthProfileStoreSnapshots(next.authStores);
  // Every router key this snapshot resolved goes to its router alone (agents/providers/router-credential-binding.ts).
  for (const entry of next.authStores) {
    bindRouterCredentialsOfStore(entry.store, next.config);
  }
  activeSnapshot = next;
  activeRefreshContext = cloneRefreshContext(refreshContext);
  setRuntimeConfigSnapshotRefreshHandler({
    refresh: async ({ sourceConfig }) => {
      const previousSnapshot = activeSnapshot;
      const currentRefreshContext = activeRefreshContext;
      if (!previousSnapshot || !currentRefreshContext) {
        return false;
      }
      const configRefreshHandler = activeConfigRefreshHandler;
      if (configRefreshHandler) {
        const handled = await configRefreshHandler({
          previousSourceConfig: previousSnapshot.sourceConfig,
          sourceConfig,
        });
        if (handled) {
          return true;
        }
      }
      const refreshed = await prepareSecretsRuntimeSnapshot({
        config: sourceConfig,
        env: currentRefreshContext.env,
        agentDirs: resolveRefreshAgentDirs(sourceConfig, currentRefreshContext),
        loadAuthStore: currentRefreshContext.loadAuthStore,
      });
      activateSecretsRuntimeSnapshot(refreshed);
      return true;
    },
  });
}

export function getActiveSecretsRuntimeSnapshot(): PreparedSecretsRuntimeSnapshot | null {
  if (!activeSnapshot) {
    return null;
  }
  const snapshot = cloneSnapshot(activeSnapshot);
  if (activeRefreshContext) {
    preparedSnapshotRefreshContext.set(snapshot, cloneRefreshContext(activeRefreshContext));
  }
  return snapshot;
}

export function getActiveRuntimeWebToolsMetadata(): RuntimeWebToolsMetadata | null {
  if (!activeSnapshot) {
    return null;
  }
  return structuredClone(activeSnapshot.webTools);
}

export function resolveCommandSecretsFromActiveRuntimeSnapshot(params: {
  commandName: string;
  targetIds: ReadonlySet<string>;
}): { assignments: CommandSecretAssignment[]; diagnostics: string[]; inactiveRefPaths: string[] } {
  if (!activeSnapshot) {
    throw new Error("Secrets runtime snapshot is not active.");
  }
  if (params.targetIds.size === 0) {
    return { assignments: [], diagnostics: [], inactiveRefPaths: [] };
  }
  const inactiveRefPaths = [
    ...new Set(
      activeSnapshot.warnings
        .filter((warning) => warning.code === "SECRETS_REF_IGNORED_INACTIVE_SURFACE")
        .map((warning) => warning.path),
    ),
  ];
  const resolved = collectCommandSecretAssignmentsFromSnapshot({
    sourceConfig: activeSnapshot.sourceConfig,
    resolvedConfig: activeSnapshot.config,
    commandName: params.commandName,
    targetIds: params.targetIds,
    inactiveRefPaths: new Set(inactiveRefPaths),
  });
  return {
    assignments: resolved.assignments,
    diagnostics: resolved.diagnostics,
    inactiveRefPaths,
  };
}

export function clearSecretsRuntimeSnapshot(): void {
  clearActiveSecretsRuntimeState();
}

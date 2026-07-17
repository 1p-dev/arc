import { resolveOpenClawAgentDir } from "../agents/agent-paths.js";
import { listAgentIds, resolveAgentDir } from "../agents/agent-scope.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForSecretsRuntime,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles.js";
import { composeAgentsListFromFiles } from "../config/agent-files.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { resolveUserPath } from "../utils.js";
import {
  collectCommandSecretAssignmentsFromSnapshot,
  type CommandSecretAssignment,
} from "./command-config.js";
import { resolveSecretRefValue, resolveSecretRefValues } from "./resolve.js";
import { collectAuthStoreAssignments } from "./runtime-auth-collectors.js";
import { collectConfigAssignments } from "./runtime-config-collectors.js";
import {
  applyResolvedAssignments,
  createResolverContext,
  isNativeEasyVaultRef,
  isOptionalSecretAssignmentPath,
  pushWarning,
  type SecretResolverWarning,
} from "./runtime-shared.js";
import { resolveRuntimeWebTools, type RuntimeWebToolsMetadata } from "./runtime-web-tools.js";
import { assertExpectedResolvedSecretValue } from "./secret-value.js";
import {
  createVaultResolverForSecretPath,
  vaultConsumerForSecretPath,
} from "./vault-resolution.js";

export type { SecretResolverWarning } from "./runtime-shared.js";

export type PreparedSecretsRuntimeSnapshot = {
  sourceConfig: OpenClawConfig;
  config: OpenClawConfig;
  authStores: Array<{ agentDir: string; store: AuthProfileStore }>;
  warnings: SecretResolverWarning[];
  webTools: RuntimeWebToolsMetadata;
};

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
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_AGENT_DIR",
  "PI_CODING_AGENT_DIR",
  "OPENCLAW_TEST_FAST",
] as const;

let activeSnapshot: PreparedSecretsRuntimeSnapshot | null = null;
let activeRefreshContext: SecretsRuntimeRefreshContext | null = null;
const preparedSnapshotRefreshContext = new WeakMap<
  PreparedSecretsRuntimeSnapshot,
  SecretsRuntimeRefreshContext
>();

function cloneSnapshot(snapshot: PreparedSecretsRuntimeSnapshot): PreparedSecretsRuntimeSnapshot {
  return {
    sourceConfig: structuredClone(snapshot.sourceConfig),
    config: structuredClone(snapshot.config),
    authStores: snapshot.authStores.map((entry) => ({
      agentDir: entry.agentDir,
      store: structuredClone(entry.store),
    })),
    warnings: snapshot.warnings.map((warning) => ({ ...warning })),
    webTools: structuredClone(snapshot.webTools),
  };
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
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearRuntimeAuthProfileStoreSnapshots();
}

function collectCandidateAgentDirs(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs = new Set<string>();
  dirs.add(resolveUserPath(resolveOpenClawAgentDir(env), env));
  for (const agentId of listAgentIds(config)) {
    dirs.add(resolveUserPath(resolveAgentDir(config, agentId, env), env));
  }
  return [...dirs];
}

function resolveRefreshAgentDirs(
  config: OpenClawConfig,
  context: SecretsRuntimeRefreshContext,
): string[] {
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

async function resolveNativeVaultAssignmentOrDisable(params: {
  assignment: import("./runtime-shared.js").SecretAssignment;
  sourceConfig: OpenClawConfig;
  context: ReturnType<typeof createResolverContext>;
}): Promise<void> {
  const { assignment, sourceConfig, context } = params;
  try {
    const value = await resolveSecretRefValue(assignment.ref, {
      config: sourceConfig,
      env: context.env,
      cache: context.cache,
      vaultResolver: createVaultResolverForSecretPath({
        path: assignment.path,
        consumer: assignment.vaultConsumer,
      }),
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
  } catch {
    const warningPath = assignment.warningPath ?? assignment.path;
    assignment.disable?.();
    if (!assignment.disable) {
      assignment.apply(undefined);
    }
    pushWarning(context, {
      code: "NATIVE_VAULT_REF_UNRESOLVED_DISABLED",
      path: warningPath,
      message: `${warningPath}: native Easy Vault item is unavailable; this runtime consumer is disabled until the item is restored.`,
    });
  }
}

export async function prepareSecretsRuntimeSnapshot(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentDirs?: string[];
  loadAuthStore?: (agentDir?: string) => AuthProfileStore;
}): Promise<PreparedSecretsRuntimeSnapshot> {
  const runtimeEnv = mergeSecretsRuntimeEnv(params.env);
  const sourceConfig = structuredClone(params.config);
  // Compose per-agent files into the RESOLVED side before anything derives
  // from it (agent-dir enumeration for auth stores, the runtime snapshot).
  // The SOURCE side stays at the on-disk shape -- write merge-patches project
  // against it. No-op when OPENCLAW_AGENT_FILES is off or no files exist.
  const resolvedConfig = composeAgentsListFromFiles(structuredClone(params.config), {
    logger: console,
  });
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
  for (const agentDir of candidateDirs) {
    const store = structuredClone(loadAuthStore(agentDir));
    collectAuthStoreAssignments({
      store,
      context,
      agentDir,
    });
    authStores.push({ agentDir, store });
  }

  // Channel and model-provider secrets degrade instead of bricking boot: a
  // missing integration credential disables only that surface. Other source
  // types stay fail-closed, except native Vault refs handled independently below.
  for (const assignment of context.assignments) {
    if (isOptionalSecretAssignmentPath(assignment.path)) {
      assignment.optional = true;
    }
  }
  const requiredAssignments = context.assignments.filter((assignment) => !assignment.optional);
  const optionalAssignments = context.assignments.filter((assignment) => assignment.optional);

  // A missing native Vault item is a local configuration problem, not a reason
  // to take down the entire gateway. Resolve it independently so only that
  // runtime consumer is disabled; it never falls back to a legacy source.
  const nativeVaultAssignments = requiredAssignments.filter((assignment) =>
    isNativeEasyVaultRef(assignment.ref),
  );
  const remainingRequiredAssignments = requiredAssignments.filter(
    (assignment) => !isNativeEasyVaultRef(assignment.ref),
  );

  if (remainingRequiredAssignments.length > 0) {
    const assignmentsByConsumer = new Map<string, typeof remainingRequiredAssignments>();
    for (const assignment of remainingRequiredAssignments) {
      const consumer = assignment.vaultConsumer ?? vaultConsumerForSecretPath(assignment.path);
      const group = assignmentsByConsumer.get(consumer) ?? [];
      group.push(assignment);
      assignmentsByConsumer.set(consumer, group);
    }
    for (const [consumer, assignments] of assignmentsByConsumer) {
      const refs = assignments.map((assignment) => assignment.ref);
      const resolved = await resolveSecretRefValues(refs, {
        config: sourceConfig,
        env: context.env,
        cache: context.cache,
        vaultResolver: createVaultResolverForSecretPath({
          path: assignments[0].path,
          consumer,
          purpose: `resolve ${assignments.length} runtime secret assignment${assignments.length === 1 ? "" : "s"}`,
        }),
      });
      applyResolvedAssignments({ assignments, resolved });
    }
  }

  for (const assignment of nativeVaultAssignments) {
    await resolveNativeVaultAssignmentOrDisable({ assignment, sourceConfig, context });
  }

  // Optional integration secrets resolve one ref at a time so a single missing
  // credential degrades just that surface rather than the whole batch. Mirrors
  // the graceful downgrade already used for web-tool keys (runtime-web-tools.ts).
  for (const assignment of optionalAssignments) {
    try {
      const value = await resolveSecretRefValue(assignment.ref, {
        config: sourceConfig,
        env: context.env,
        cache: context.cache,
        vaultResolver: createVaultResolverForSecretPath({
          path: assignment.path,
          consumer: assignment.vaultConsumer,
        }),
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
    } catch (err) {
      // Clear the surface so downstream startup sees "no secret" instead of an
      // unresolved SecretRef object, and record why it degraded.
      assignment.apply(undefined);
      const isModelProvider = assignment.path.startsWith("models.providers.");
      pushWarning(context, {
        code: isModelProvider
          ? "MODEL_PROVIDER_SECRET_UNRESOLVED_DISABLED"
          : "CHANNEL_SECRET_UNRESOLVED_DISABLED",
        path: assignment.path,
        message: `${assignment.path}: ${String(
          err,
        )} -- ${isModelProvider ? "model-provider" : "channel"} secret unresolved; this surface is disabled until it is provided.`,
      });
    }
  }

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
  preparedSnapshotRefreshContext.set(snapshot, {
    env: runtimeEnv,
    explicitAgentDirs: params.agentDirs?.length ? [...candidateDirs] : null,
    loadAuthStore,
  });
  return snapshot;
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
  activeSnapshot = next;
  activeRefreshContext = cloneRefreshContext(refreshContext);
  setRuntimeConfigSnapshotRefreshHandler({
    refresh: async ({ sourceConfig }) => {
      if (!activeSnapshot || !activeRefreshContext) {
        return false;
      }
      const refreshed = await prepareSecretsRuntimeSnapshot({
        config: sourceConfig,
        env: activeRefreshContext.env,
        agentDirs: resolveRefreshAgentDirs(sourceConfig, activeRefreshContext),
        loadAuthStore: activeRefreshContext.loadAuthStore,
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

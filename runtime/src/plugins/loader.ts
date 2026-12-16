import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createJiti } from "jiti";
import { isSamePath, isWithin } from "../canon/paths.js";
import type { ChannelPlugin } from "../channels/plugins/types.js";
import { isChannelConfigured } from "../config/channel-configured.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { isCoreBootTraceEnabled } from "../gateway/core-boot-trace.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { openBoundaryFileSync } from "../infra/boundary-file-read.js";
import { isGatewayProcess } from "../infra/gateway-process-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveUserPath } from "../utils.js";
import { inspectBundleMcpRuntimeSupport } from "./bundle-mcp.js";
import { clearPluginCommands } from "./command-registry-state.js";
import {
  applyTestPluginDefaults,
  normalizePluginsConfig,
  resolveEffectiveEnableState,
  resolveMemorySlotDecision,
  type NormalizedPluginsConfig,
} from "./config-state.js";
import { CORE_SUCCEEDED_PLUGIN_IDS, installCoreCommands } from "./core-registrations.js";
import { discoverPlayerOnePlugins } from "./discovery.js";
import { initializeGlobalHookRunner } from "./hook-runner-global.js";
import { clearPluginInteractiveHandlers } from "./interactive.js";
import { loadPluginManifestRegistry } from "./manifest-registry.js";
import {
  clearMemoryPromptSection,
  getMemoryPromptSectionBuilder,
  restoreMemoryPromptSection,
} from "./memory-prompt-section.js";
import { registerNativeOperatorSdkRoot } from "./native-sdk-resolver.js";
import {
  clearOperatorPluginRegistrations,
  recordOperatorPluginRegistration,
  setOperatorPluginRegistrationResolver,
} from "./operator-extensions/registration-state.js";
import { getOperatorExtensions } from "./operator-extensions/state.js";
import { safeStatSync } from "./path-safety.js";
import { createEmptyPluginRegistry, createPluginRegistry, type PluginRecord, type PluginRegistry } from "./registry.js";
import { resolvePluginCacheInputs } from "./roots.js";
import { setActivePluginRegistry } from "./runtime.js";
import type { CreatePluginRuntimeOptions } from "./runtime/index.js";
import { publishedPluginRuntimeFactory } from "./runtime/published-factory.js";
import type { PluginRuntime } from "./runtime/types.js";
import { validateJsonSchemaValue } from "./schema-validator.js";
import {
  buildPluginLoaderAliasMap,
  buildPluginLoaderJitiOptions,
  listPluginSdkAliasCandidates,
  listPluginSdkExportedSubpaths,
  resolveExtensionApiAlias,
  resolvePluginSdkAliasCandidateOrder,
  resolvePluginSdkAliasFile,
  resolvePluginRuntimeModulePath,
  resolvePluginSdkScopedAliasMap,
  shouldPreferNativeJiti,
} from "./sdk-alias.js";
import type {
  PlayerOnePluginDefinition,
  PlayerOnePluginModule,
  PluginDiagnostic,
  PluginGatewayMethodScope,
  PluginBundleFormat,
  PluginFormat,
  PluginLogger,
} from "./types.js";
import { checkVitestSourcePluginLoad, resolveVitestBundledPluginModule } from "./vitest-source-plugin-load.js";

export type PluginLoadResult = PluginRegistry;

export type PluginLoadOptions = {
  config?: PlayerOneConfig;
  workspaceDir?: string;
  // Allows callers to resolve plugin roots and load paths against an explicit env
  // instead of the process-global environment.
  env?: NodeJS.ProcessEnv;
  logger?: PluginLogger;
  coreGatewayHandlers?: Record<string, GatewayRequestHandler>;
  runtimeOptions?: CreatePluginRuntimeOptions;
  /**
   * `false`: do not keep this load's result. From an activating caller it also
   * rediscovers plugins and rereads their manifests; a snapshot
   * (`activate: false`, which requires it) keeps those caches (#824).
   */
  cache?: boolean;
  mode?: "full" | "validate";
  onlyPluginIds?: string[];
  includeSetupOnlyChannelPlugins?: boolean;
  /**
   * Prefer `setupEntry` for configured channel plugins that explicitly opt in
   * via package metadata because their setup entry covers the pre-listen startup surface.
   */
  preferSetupRuntimeForChannelPlugins?: boolean;
  activate?: boolean;
  throwOnLoadError?: boolean;
  /**
   * Read-only snapshot loads (`activate: false`) that only enumerate providers may
   * opt into a dedicated registry cache keyed by the plugin-set cache key. This keeps
   * the per-turn model-resolution hot path (suppression + discovery) from re-running
   * the full per-plugin register() loop — which blocks the event loop for ~180ms with
   * ~45 plugins — every call. Safe because the provider list is a pure function of the
   * plugin set (captured by the cache key), and the snapshot cache is kept separate
   * from the activating registry cache so it can never feed a load that needs commands
   * globally registered. Implies `activate: false`.
   */
  cacheProviderSnapshot?: boolean;
};

export class PluginLoadFailureError extends Error {
  readonly pluginIds: string[];
  readonly registry: PluginRegistry;

  constructor(registry: PluginRegistry) {
    const failedPlugins = registry.plugins.filter((entry) => entry.status === "error");
    const summary = failedPlugins
      .map((entry) => `${entry.id}: ${entry.error ?? "unknown plugin load error"}`)
      .join("; ");
    super(`plugin load failed: ${summary}`);
    this.name = "PluginLoadFailureError";
    this.pluginIds = failedPlugins.map((entry) => entry.id);
    this.registry = registry;
  }
}

/**
 * One REGISTRATION per plugin per process (operator ruling, 2026-08-30).
 *
 * A generation is the full registry for one set of discovery inputs -- the
 * workspace, the plugins config and installs, the env the roots resolve
 * against, and the two channel-mode flags -- built by discovering every
 * candidate and calling each plugin's `register()` exactly once. Every caller
 * then reads a VIEW of it: `onlyPluginIds` is a filter over the generation,
 * an activating caller installs the hook runner from the view, a
 * provider-snapshot caller reads the same providers without activating. The
 * runtime binding flags never partition anything: the plugin runtime has been
 * late-binding to the runtime for every caller since the flags became no-ops
 * (`plugins/runtime/index.ts`), so a registration made for one caller serves
 * all of them.
 *
 * Before this, the cache key also carried the caller's plugin-id scope and the
 * three binding flags, so the runtime boot, the model-catalogue snapshot, the
 * web-search snapshot and the last full wiring each ran `register()` for every
 * plugin: four passes per boot on mai, four `inbound_claim` hooks, and a
 * process-wide slot that threw on the second pass took the runtime down
 * (deploy 63). Every `globalThis.__*` one-shot guard in the plugin's boot
 * existed for those passes.
 *
 * `globalsInstalled` says whether the build published the process-wide side
 * effects of registration (commands, interactive handlers, the memory prompt
 * section). A generation first built by a NON-activating caller suppresses
 * them, exactly as a snapshot load always has; the first activating caller
 * then rebuilds once with them installed. On the runtime the boot pass is the
 * first load, so that rebuild never happens there.
 */
type PluginGeneration = {
  key: string;
  /** Candidate roots already processed (registered, disabled, overridden or failed). */
  processedRoots: Set<string>;
  /** Candidate order for these inputs, so a view lists plugins as one load would. */
  candidateIndex: Map<string, number>;
  /**
   * The one registry every plugin of this generation registers into, so the
   * cross-plugin rules (a runtime method or an HTTP route already taken, a
   * duplicate plugin id) run at registration exactly as they always did; a
   * view is a filter over it by plugin id. Created by the first build with
   * that build's logger, runtime and core handlers.
   */
  registry: PluginRegistry | null;
  createApi: ReturnType<typeof createPluginRegistry>["createApi"] | null;
  seenIds: Map<string, PluginRecord["origin"]>;
  selectedMemoryPluginId: string | null;
  memorySlotMatched: boolean;
  /** True once an unscoped build has processed every candidate. */
  complete: boolean;
  memoryPromptBuilder: ReturnType<typeof getMemoryPromptSectionBuilder>;
  globalsInstalled: boolean;
  views: Map<string, PluginRegistry>;
};

function createGeneration(key: string, globalsInstalled: boolean): PluginGeneration {
  return {
    key,
    processedRoots: new Set(),
    candidateIndex: new Map(),
    registry: null,
    createApi: null,
    seenIds: new Map(),
    selectedMemoryPluginId: null,
    memorySlotMatched: false,
    complete: false,
    memoryPromptBuilder: undefined,
    globalsInstalled,
    views: new Map(),
  };
}

const MAX_PLUGIN_REGISTRY_CACHE_ENTRIES = 128;
let pluginRegistryCacheEntryCap = MAX_PLUGIN_REGISTRY_CACHE_ENTRIES;
const generationCache = new Map<string, PluginGeneration>();
const openAllowlistWarningCache = new Set<string>();
const LAZY_RUNTIME_REFLECTION_KEYS = [
  "version",
  "process",
  "config",
  "agent",
  "subagent",
  "system",
  "media",
  "tts",
  "stt",
  "channel",
  "events",
  "logging",
  "state",
  "modelAuth",
] as const satisfies readonly (keyof PluginRuntime)[];

/** The first generation build of the process has been traced (see traceBoot). */
let firstBuildTraced = false;

export function clearPluginLoaderCache(): void {
  generationCache.clear();
  openAllowlistWarningCache.clear();
  clearMemoryPromptSection();
  clearOperatorPluginRegistrations();
}

const defaultLogger = () => createSubsystemLogger("plugins");

// Native require for compiled plugin entries: every .cjs entry, and a bundled
// entry that is already JavaScript (dist/extensions/<id>/index.js). Node
// (>=22.12) requires CommonJS and ESM graphs alike, so there is nothing for
// jiti to do -- and routing a .cjs entry through jiti regressed badly where the
// fsCache is cold (k8s images): every transitive ESM chunk of the runtime dist
// fell into the babel transform, ~30s and ~700MB per boot.
const nativeRequire = createRequire(import.meta.url);

export const __testing = {
  buildPluginLoaderJitiOptions,
  buildPluginLoaderAliasMap,
  listPluginSdkAliasCandidates,
  listPluginSdkExportedSubpaths,
  resolveExtensionApiAlias,
  resolvePluginSdkScopedAliasMap,
  resolvePluginSdkAliasCandidateOrder,
  resolvePluginSdkAliasFile,
  resolvePluginRuntimeModulePath,
  shouldPreferNativeJiti,
  get maxPluginRegistryCacheEntries() {
    return pluginRegistryCacheEntryCap;
  },
  setMaxPluginRegistryCacheEntriesForTest(value?: number) {
    pluginRegistryCacheEntryCap =
      typeof value === "number" && Number.isFinite(value) && value > 0
        ? Math.max(1, Math.floor(value))
        : MAX_PLUGIN_REGISTRY_CACHE_ENTRIES;
  },
};

function getCachedGeneration(key: string): PluginGeneration | undefined {
  const cached = generationCache.get(key);
  if (!cached) {
    return undefined;
  }
  generationCache.delete(key);
  generationCache.set(key, cached);
  return cached;
}

function setCachedGeneration(key: string, generation: PluginGeneration): void {
  if (generationCache.has(key)) {
    generationCache.delete(key);
  }
  generationCache.set(key, generation);
  while (generationCache.size > pluginRegistryCacheEntryCap) {
    const oldestKey = generationCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    generationCache.delete(oldestKey);
  }
}

function buildCacheKey(params: {
  plugins: NormalizedPluginsConfig;
  installs?: Record<string, PluginInstallRecord>;
  env: NodeJS.ProcessEnv;
  includeSetupOnlyChannelPlugins?: boolean;
  preferSetupRuntimeForChannelPlugins?: boolean;
}): string {
  const { roots, loadPaths } = resolvePluginCacheInputs({
    loadPaths: params.plugins.loadPaths,
    env: params.env,
  });
  const installs = Object.fromEntries(
    Object.entries(params.installs ?? {}).map(([pluginId, install]) => [
      pluginId,
      {
        ...install,
        installPath:
          typeof install.installPath === "string"
            ? resolveUserPath(install.installPath, params.env)
            : install.installPath,
        sourcePath:
          typeof install.sourcePath === "string" ? resolveUserPath(install.sourcePath, params.env) : install.sourcePath,
      },
    ]),
  );
  const setupOnlyKey = params.includeSetupOnlyChannelPlugins === true ? "setup-only" : "runtime";
  const startupChannelMode = params.preferSetupRuntimeForChannelPlugins === true ? "prefer-setup" : "full";
  const operatorKey = getOperatorExtensions()
    .packages.filter((pkg) => pkg.hasCode)
    .map((pkg) => `${pkg.id}@${pkg.root}`)
    .join(",");
  return `${roots.workspace ?? ""}::${roots.global ?? ""}::${roots.stock ?? ""}::${operatorKey}::${JSON.stringify({
    ...params.plugins,
    installs,
    loadPaths,
  })}::${setupOnlyKey}::${startupChannelMode}`;
}

function normalizeScopedPluginIds(ids?: string[]): string[] | undefined {
  if (!ids) {
    return undefined;
  }
  const normalized = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean))).toSorted();
  return normalized.length > 0 ? normalized : undefined;
}

function validatePluginConfig(params: { schema?: Record<string, unknown>; cacheKey?: string; value?: unknown }): {
  ok: boolean;
  value?: Record<string, unknown>;
  errors?: string[];
} {
  const schema = params.schema;
  if (!schema) {
    return { ok: true, value: params.value as Record<string, unknown> | undefined };
  }
  const cacheKey = params.cacheKey ?? JSON.stringify(schema);
  const result = validateJsonSchemaValue({
    schema,
    cacheKey,
    value: params.value ?? {},
  });
  if (result.ok) {
    return { ok: true, value: params.value as Record<string, unknown> | undefined };
  }
  return { ok: false, errors: result.errors.map((error) => error.text) };
}

function resolvePluginModuleExport(moduleExport: unknown): {
  definition?: PlayerOnePluginDefinition;
  register?: PlayerOnePluginDefinition["register"];
} {
  const resolved =
    moduleExport && typeof moduleExport === "object" && "default" in (moduleExport as Record<string, unknown>)
      ? (moduleExport as { default: unknown }).default
      : moduleExport;
  if (typeof resolved === "function") {
    return {
      register: resolved as PlayerOnePluginDefinition["register"],
    };
  }
  if (resolved && typeof resolved === "object") {
    const def = resolved as PlayerOnePluginDefinition;
    const register = def.register ?? def.activate;
    return { definition: def, register };
  }
  return {};
}

function resolveSetupChannelRegistration(moduleExport: unknown): {
  plugin?: ChannelPlugin;
} {
  const resolved =
    moduleExport && typeof moduleExport === "object" && "default" in (moduleExport as Record<string, unknown>)
      ? (moduleExport as { default: unknown }).default
      : moduleExport;
  if (!resolved || typeof resolved !== "object") {
    return {};
  }
  const setup = resolved as {
    plugin?: unknown;
  };
  if (!setup.plugin || typeof setup.plugin !== "object") {
    return {};
  }
  return {
    plugin: setup.plugin as ChannelPlugin,
  };
}

function shouldLoadChannelPluginInSetupRuntime(params: {
  manifestChannels: string[];
  setupSource?: string;
  startupDeferConfiguredChannelFullLoadUntilAfterListen?: boolean;
  cfg: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
  preferSetupRuntimeForChannelPlugins?: boolean;
}): boolean {
  if (!params.setupSource || params.manifestChannels.length === 0) {
    return false;
  }
  if (
    params.preferSetupRuntimeForChannelPlugins &&
    params.startupDeferConfiguredChannelFullLoadUntilAfterListen === true
  ) {
    return true;
  }
  return !params.manifestChannels.some((channelId) => isChannelConfigured(params.cfg, channelId, params.env));
}

function createPluginRecord(params: {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  bundleCapabilities?: string[];
  source: string;
  rootDir?: string;
  origin: PluginRecord["origin"];
  workspaceDir?: string;
  enabled: boolean;
  configSchema: boolean;
  declaredChannelIds?: string[];
  declaredProviderIds?: string[];
  declaredProviderAttachments?: string[];
  declaredProviderReplaces?: string[];
  declaredConnectionClients?: string[];
}): PluginRecord {
  return {
    id: params.id,
    name: params.name ?? params.id,
    description: params.description,
    version: params.version,
    format: params.format ?? "player-one",
    bundleFormat: params.bundleFormat,
    bundleCapabilities: params.bundleCapabilities,
    source: params.source,
    rootDir: params.rootDir,
    origin: params.origin,
    workspaceDir: params.workspaceDir,
    enabled: params.enabled,
    status: params.enabled ? "loaded" : "disabled",
    toolNames: [],
    hookNames: [],
    declaredChannelIds: params.declaredChannelIds ?? [],
    ...(params.declaredProviderIds ? { declaredProviderIds: params.declaredProviderIds } : {}),
    ...(params.declaredProviderAttachments ? { declaredProviderAttachments: params.declaredProviderAttachments } : {}),
    ...(params.declaredProviderReplaces ? { declaredProviderReplaces: params.declaredProviderReplaces } : {}),
    ...(params.declaredConnectionClients ? { declaredConnectionClients: params.declaredConnectionClients } : {}),
    channelIds: [],
    providerIds: [],
    attachedProviderIds: [],
    speechProviderIds: [],
    mediaUnderstandingProviderIds: [],
    imageGenerationProviderIds: [],
    webSearchProviderIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpRoutes: 0,
    hookCount: 0,
    configSchema: params.configSchema,
    configUiHints: undefined,
    configJsonSchema: undefined,
  };
}

/**
 * Plugins whose load/register failure must take the runtime DOWN rather than boot it into a
 * broken state (the pattern that caught the 2026-06-22 stale-deploy: a silent failure boots a
 * dead shell). Empty since THE FLIP (plugin-migration chunk 23): team-orchestration's
 * registrations are the runtime's own (`gateway/player-one-registrations/install.ts`), so there is
 * no critical plugin left -- a compile failure in the flipped surface fails the BUILD, which
 * is even louder.
 */
const CRITICAL_PLUGIN_IDS = new Set<string>([]);

/**
 * Plugin ids the runtime has RETIRED: their registrations are core now, and any copy that
 * still carries the manifest -- a PVC extensions dir, a bare-metal install, a rollback or
 * patch copy beside a discovery root (the deploy-64 shape) -- must never load again: it
 * would double-register the flipped surface with a stale bundle. Refused at the id level,
 * before entry/enable resolution, with a warn diagnostic; config scrubbing
 * (container-bootstrap) converges the load paths, but this refusal does not depend on it.
 */
const RETIRED_PLUGIN_IDS = CORE_SUCCEEDED_PLUGIN_IDS;

function recordPluginError(params: {
  logger: PluginLogger;
  registry: PluginRegistry;
  record: PluginRecord;
  seenIds: Map<string, PluginRecord["origin"]>;
  pluginId: string;
  origin: PluginRecord["origin"];
  error: unknown;
  logPrefix: string;
  diagnosticMessagePrefix: string;
  /** True only on the real runtime activation pass (`shouldActivate && !validateOnly`); never
   *  on validate/snapshot/scoped loads, where a recorded error must stay non-fatal. */
  fatalOnCriticalActivation: boolean;
}) {
  const errorText =
    process.env.PLAYER_ONE_PLUGIN_LOADER_DEBUG_STACKS === "1" &&
    params.error instanceof Error &&
    typeof params.error.stack === "string"
      ? params.error.stack
      : String(params.error);
  const deprecatedApiHint =
    errorText.includes("api.registerHttpHandler") && errorText.includes("is not a function")
      ? "deprecated api.registerHttpHandler(...) was removed; use api.registerHttpRoute(...) for plugin-owned routes or registerPluginHttpRoute(...) for dynamic lifecycle routes"
      : null;
  const displayError = deprecatedApiHint ? `${deprecatedApiHint} (${errorText})` : errorText;
  params.logger.error(`${params.logPrefix}${displayError}`);
  params.record.status = "error";
  params.record.error = displayError;
  params.registry.plugins.push(params.record);
  params.seenIds.set(params.pluginId, params.origin);
  params.registry.diagnostics.push({
    level: "error",
    pluginId: params.record.id,
    source: params.record.source,
    message: `${params.diagnosticMessagePrefix}${displayError}`,
  });

  if (
    params.fatalOnCriticalActivation &&
    CRITICAL_PLUGIN_IDS.has(params.record.id) &&
    process.env.PLAYER_ONE_ALLOW_CRITICAL_PLUGIN_FAILURE !== "1"
  ) {
    params.logger.error(
      `[plugins] FATAL: critical plugin "${params.record.id}" failed to load/register, so the ` +
        `gateway cannot serve app RPCs -- every method would answer "unknown method" and the UI ` +
        `would fall back to onboarding. Exiting so the failure is visible and systemd restarts; a ` +
        `broken or version-skewed deploy must fail loud, not boot into a dead shell. Set ` +
        `PLAYER_ONE_ALLOW_CRITICAL_PLUGIN_FAILURE=1 to boot anyway. Error: ${displayError}`,
    );
    process.exit(1);
  }
}

function pushDiagnostics(diagnostics: PluginDiagnostic[], append: PluginDiagnostic[]) {
  diagnostics.push(...append);
}

function maybeThrowOnPluginLoadError(registry: PluginRegistry, throwOnLoadError: boolean | undefined): void {
  if (!throwOnLoadError) {
    return;
  }
  if (!registry.plugins.some((entry) => entry.status === "error")) {
    return;
  }
  throw new PluginLoadFailureError(registry);
}

type PathMatcher = {
  exact: Set<string>;
  dirs: string[];
};

type InstallTrackingRule = {
  trackedWithoutPaths: boolean;
  matcher: PathMatcher;
};

type PluginProvenanceIndex = {
  loadPathMatcher: PathMatcher;
  installRules: Map<string, InstallTrackingRule>;
};

function createPathMatcher(): PathMatcher {
  return { exact: new Set<string>(), dirs: [] };
}

function addPathToMatcher(matcher: PathMatcher, rawPath: string, env: NodeJS.ProcessEnv = process.env): void {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return;
  }
  const resolved = resolveUserPath(trimmed, env);
  if (!resolved) {
    return;
  }
  if (matcher.exact.has(resolved) || matcher.dirs.includes(resolved)) {
    return;
  }
  const stat = safeStatSync(resolved);
  if (stat?.isDirectory()) {
    matcher.dirs.push(resolved);
    return;
  }
  matcher.exact.add(resolved);
}

function matchesPathMatcher(matcher: PathMatcher, sourcePath: string): boolean {
  if (matcher.exact.has(sourcePath)) {
    return true;
  }
  // Spelling-aware on both halves: the matcher holds CONFIGURED paths
  // (`plugins.load.paths`, `plugins.installs[*].installPath`) while the
  // candidate source is DERIVED from `resolvePlayerOneConfigHome`. Raw, a plugin
  // recorded before the 2026-09-02 spelling flip stops matching its own
  // registration and loses explicit-install precedence to a bundled copy.
  for (const exactPath of matcher.exact) {
    if (isSamePath(exactPath, sourcePath)) {
      return true;
    }
  }
  return matcher.dirs.some((dirPath) => isWithin(dirPath, sourcePath));
}

function buildProvenanceIndex(params: {
  config: PlayerOneConfig;
  normalizedLoadPaths: string[];
  env: NodeJS.ProcessEnv;
}): PluginProvenanceIndex {
  const loadPathMatcher = createPathMatcher();
  for (const loadPath of params.normalizedLoadPaths) {
    addPathToMatcher(loadPathMatcher, loadPath, params.env);
  }

  const installRules = new Map<string, InstallTrackingRule>();
  const installs = params.config.plugins?.installs ?? {};
  for (const [pluginId, install] of Object.entries(installs)) {
    const rule: InstallTrackingRule = {
      trackedWithoutPaths: false,
      matcher: createPathMatcher(),
    };
    const trackedPaths = [install.installPath, install.sourcePath]
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean);
    if (trackedPaths.length === 0) {
      rule.trackedWithoutPaths = true;
    } else {
      for (const trackedPath of trackedPaths) {
        addPathToMatcher(rule.matcher, trackedPath, params.env);
      }
    }
    installRules.set(pluginId, rule);
  }

  return { loadPathMatcher, installRules };
}

function isTrackedByProvenance(params: {
  pluginId: string;
  source: string;
  index: PluginProvenanceIndex;
  env: NodeJS.ProcessEnv;
}): boolean {
  const sourcePath = resolveUserPath(params.source, params.env);
  const installRule = params.index.installRules.get(params.pluginId);
  if (installRule) {
    if (installRule.trackedWithoutPaths) {
      return true;
    }
    if (matchesPathMatcher(installRule.matcher, sourcePath)) {
      return true;
    }
  }
  return matchesPathMatcher(params.index.loadPathMatcher, sourcePath);
}

function matchesExplicitInstallRule(params: {
  pluginId: string;
  source: string;
  index: PluginProvenanceIndex;
  env: NodeJS.ProcessEnv;
}): boolean {
  const sourcePath = resolveUserPath(params.source, params.env);
  const installRule = params.index.installRules.get(params.pluginId);
  if (!installRule || installRule.trackedWithoutPaths) {
    return false;
  }
  return matchesPathMatcher(installRule.matcher, sourcePath);
}

function resolveCandidateDuplicateRank(params: {
  candidate: ReturnType<typeof discoverPlayerOnePlugins>["candidates"][number];
  manifestByRoot: Map<string, ReturnType<typeof loadPluginManifestRegistry>["plugins"][number]>;
  provenance: PluginProvenanceIndex;
  env: NodeJS.ProcessEnv;
}): number {
  const manifestRecord = params.manifestByRoot.get(params.candidate.rootDir);
  const pluginId = manifestRecord?.id;
  const isExplicitInstall =
    params.candidate.origin === "global" &&
    pluginId !== undefined &&
    matchesExplicitInstallRule({
      pluginId,
      source: params.candidate.source,
      index: params.provenance,
      env: params.env,
    });

  if (params.candidate.operatorExtension) {
    // The install's operator extension outranks every copy of its id.
    return -1;
  }
  if (params.candidate.origin === "config") {
    return 0;
  }
  if (params.candidate.origin === "global" && isExplicitInstall) {
    return 1;
  }
  if (params.candidate.origin === "bundled") {
    // Bundled plugin ids stay reserved unless the operator configured an override.
    return 2;
  }
  if (params.candidate.origin === "workspace") {
    return 3;
  }
  return 4;
}

function compareDuplicateCandidateOrder(params: {
  left: ReturnType<typeof discoverPlayerOnePlugins>["candidates"][number];
  right: ReturnType<typeof discoverPlayerOnePlugins>["candidates"][number];
  manifestByRoot: Map<string, ReturnType<typeof loadPluginManifestRegistry>["plugins"][number]>;
  provenance: PluginProvenanceIndex;
  env: NodeJS.ProcessEnv;
}): number {
  const leftPluginId = params.manifestByRoot.get(params.left.rootDir)?.id;
  const rightPluginId = params.manifestByRoot.get(params.right.rootDir)?.id;
  if (!leftPluginId || leftPluginId !== rightPluginId) {
    return 0;
  }
  return (
    resolveCandidateDuplicateRank({
      candidate: params.left,
      manifestByRoot: params.manifestByRoot,
      provenance: params.provenance,
      env: params.env,
    }) -
    resolveCandidateDuplicateRank({
      candidate: params.right,
      manifestByRoot: params.manifestByRoot,
      provenance: params.provenance,
      env: params.env,
    })
  );
}

function warnWhenAllowlistIsOpen(params: {
  logger: PluginLogger;
  pluginsEnabled: boolean;
  allow: string[];
  warningCacheKey: string;
  discoverablePlugins: Array<{
    id: string;
    source: string;
    origin: PluginRecord["origin"];
    operatorExtension?: boolean;
  }>;
}) {
  if (!params.pluginsEnabled) {
    return;
  }
  if (params.allow.length > 0) {
    return;
  }
  const nonBundled = params.discoverablePlugins.filter(
    (entry) => entry.origin !== "bundled" && entry.operatorExtension !== true,
  );
  if (nonBundled.length === 0) {
    return;
  }
  if (openAllowlistWarningCache.has(params.warningCacheKey)) {
    return;
  }
  const listed = nonBundled
    .slice(0, 6)
    .map((entry) => `${entry.id} (${entry.source})`)
    .join(", ");
  const extra = nonBundled.length > 6 ? ` (+${nonBundled.length - 6} more)` : "";
  openAllowlistWarningCache.add(params.warningCacheKey);
  params.logger.warn(
    `[plugins] plugins.allow is empty; discovered non-bundled plugins may auto-load: ${listed}${extra}. Set plugins.allow to explicit trusted ids.`,
  );
}

function warnAboutUntrackedLoadedPlugins(params: {
  registry: PluginRegistry;
  provenance: PluginProvenanceIndex;
  logger: PluginLogger;
  env: NodeJS.ProcessEnv;
}) {
  for (const plugin of params.registry.plugins) {
    if (plugin.status !== "loaded" || plugin.origin === "bundled" || plugin.operatorExtension === true) {
      continue;
    }
    if (
      isTrackedByProvenance({
        pluginId: plugin.id,
        source: plugin.source,
        index: params.provenance,
        env: params.env,
      })
    ) {
      continue;
    }
    const message =
      "loaded without install/load-path provenance; treat as untracked local code and pin trust via plugins.allow or install records";
    params.registry.diagnostics.push({
      level: "warn",
      pluginId: plugin.id,
      source: plugin.source,
      message,
    });
    params.logger.warn(`[plugins] ${plugin.id}: ${message} (${plugin.source})`);
  }
}

function activatePluginRegistry(registry: PluginRegistry, cacheKey: string, config: PlayerOneConfig | undefined): void {
  setActivePluginRegistry(registry, cacheKey);
  initializeGlobalHookRunner(registry, config);
  // The runtime's own commands, appended AFTER the registry's (ruling R1):
  // every activating build cleared the table, so every activation replays.
  installCoreCommands();
}

type RegistryBuild = {
  /** The generation key the allow-list warning cache and the active-registry key are scoped by. */
  cacheKey: string;
  /**
   * Publish the process-wide side effects of registration (commands,
   * interactive handlers, the memory prompt section) and trace the boot. False
   * for a non-activating first build, which must leave a running runtime's
   * command table intact.
   */
  installGlobals: boolean;
  /** Register only these plugins now; the others stay unprocessed until a caller asks for them. */
  scopedIds?: string[];
  /** Where the registrations land. */
  generation: PluginGeneration;
  /** The discovery the generation key was derived from, so it is walked once per call. */
  discovery: ReturnType<typeof discoverPlayerOnePlugins>;
  manifestRegistry: ReturnType<typeof loadPluginManifestRegistry>;
};

/**
 * Discover every candidate for these inputs and register each plugin the
 * generation has not processed yet -- once, into its own registry slice. A
 * scoped call registers only the plugins it names (a utility process never
 * imports the bundle it did not ask for); an unscoped call completes the
 * generation. The caching, scoping and activation decisions are the
 * orchestrator's (`loadPlayerOnePlugins`); this function only registers.
 */
function registerCandidates(options: PluginLoadOptions, build: RegistryBuild): void {
  const generation = build.generation;
  const env = options.env ?? process.env;
  const cfg = applyTestPluginDefaults(options.config ?? {}, env);
  const logger = options.logger ?? defaultLogger();
  const validateOnly = options.mode === "validate";
  const normalized = normalizePluginsConfig(cfg.plugins);
  const onlyPluginIds = normalizeScopedPluginIds(build.scopedIds);
  const onlyPluginIdSet = onlyPluginIds ? new Set(onlyPluginIds) : null;
  const firstBuild = generation.registry === null;
  const includeSetupOnlyChannelPlugins = options.includeSetupOnlyChannelPlugins === true;
  const preferSetupRuntimeForChannelPlugins = options.preferSetupRuntimeForChannelPlugins === true;
  const shouldActivate = build.installGlobals;
  const cacheKey = build.cacheKey;

  // Clear previously registered process-wide state before publishing a new
  // set. Skipped for a non-activating build so a running runtime's commands
  // stay intact.
  if (shouldActivate) {
    clearPluginCommands();
    clearPluginInteractiveHandlers();
    clearMemoryPromptSection();
  }
  const jitiLoaders: Map<string, ReturnType<typeof createJiti>> = ((
    globalThis as Record<string, unknown>
  ).__jitiLoaderCache ??= new Map()) as Map<string, ReturnType<typeof createJiti>>;
  const getJiti = (modulePath: string, opts?: { includeOperatorOnly?: boolean }) => {
    const tryNative = shouldPreferNativeJiti(modulePath);
    const aliasMap = buildPluginLoaderAliasMap(modulePath, {
      includeOperatorOnly: opts?.includeOperatorOnly === true,
    });
    const cacheKey = JSON.stringify({
      tryNative,
      aliasMap: Object.entries(aliasMap).toSorted(([left], [right]) => left.localeCompare(right)),
    });
    const cached = jitiLoaders.get(cacheKey);
    if (cached) {
      return cached;
    }
    const loader = createJiti(import.meta.url, {
      // The compiled SDK modules go in as Node's own instances, so a plugin
      // loaded from TypeScript shares the gateway's graph (#832).
      ...buildPluginLoaderJitiOptions(aliasMap, nativeRequire),
      // Source .ts runtime shims import sibling ".js" specifiers that only exist
      // after build. Disable native loading for source entries so Jiti rewrites
      // those imports against the source graph, while keeping native dist/*.js
      // loading for the canonical built module graph.
      tryNative,
    });
    jitiLoaders.set(cacheKey, loader);
    return loader;
  };

  let createPluginRuntimeFactory: ((options?: CreatePluginRuntimeOptions) => PluginRuntime) | null = null;
  const resolveCreatePluginRuntime = (): ((options?: CreatePluginRuntimeOptions) => PluginRuntime) => {
    if (createPluginRuntimeFactory) {
      return createPluginRuntimeFactory;
    }
    // The process's own plugin runtime, when its graph holds one (the
    // gateway's does). Loading the module through jiti instead transpiled its
    // whole graph from source, about 3,000 modules synchronously, on the first
    // turn's tool build: five minutes of blocked event loop cold (#874).
    const published = publishedPluginRuntimeFactory();
    if (published) {
      createPluginRuntimeFactory = published;
      return published;
    }
    const runtimeModulePath = resolvePluginRuntimeModulePath();
    if (!runtimeModulePath) {
      throw new Error("Unable to resolve plugin runtime module");
    }
    const runtimeModule = getJiti(runtimeModulePath)(runtimeModulePath) as {
      createPluginRuntime?: (options?: CreatePluginRuntimeOptions) => PluginRuntime;
    };
    if (typeof runtimeModule.createPluginRuntime !== "function") {
      throw new Error("Plugin runtime module missing createPluginRuntime export");
    }
    createPluginRuntimeFactory = runtimeModule.createPluginRuntime;
    return createPluginRuntimeFactory;
  };

  // Lazily initialize the runtime so startup paths that discover/skip plugins do
  // not eagerly load every channel/runtime dependency tree.
  let resolvedRuntime: PluginRuntime | null = null;
  const resolveRuntime = (): PluginRuntime => {
    resolvedRuntime ??= resolveCreatePluginRuntime()(options.runtimeOptions);
    return resolvedRuntime;
  };
  const processRuntime = Object.freeze({
    get isGateway() {
      return isGatewayProcess();
    },
  }) satisfies PluginRuntime["process"];
  const lazyRuntimeReflectionKeySet = new Set<PropertyKey>(LAZY_RUNTIME_REFLECTION_KEYS);
  const resolveLazyRuntimeDescriptor = (prop: PropertyKey): PropertyDescriptor | undefined => {
    if (prop === "process") {
      return {
        configurable: true,
        enumerable: true,
        get() {
          return processRuntime;
        },
      };
    }
    if (!lazyRuntimeReflectionKeySet.has(prop)) {
      return Reflect.getOwnPropertyDescriptor(resolveRuntime() as object, prop);
    }
    return {
      configurable: true,
      enumerable: true,
      get() {
        return Reflect.get(resolveRuntime() as object, prop);
      },
      set(value: unknown) {
        Reflect.set(resolveRuntime() as object, prop, value);
      },
    };
  };
  const runtime = new Proxy({} as PluginRuntime, {
    get(_target, prop, receiver) {
      if (prop === "process") {
        return processRuntime;
      }
      return Reflect.get(resolveRuntime(), prop, receiver);
    },
    set(_target, prop, value, receiver) {
      if (prop === "process") {
        return false;
      }
      return Reflect.set(resolveRuntime(), prop, value, receiver);
    },
    has(_target, prop) {
      return lazyRuntimeReflectionKeySet.has(prop) || Reflect.has(resolveRuntime(), prop);
    },
    ownKeys() {
      return [...LAZY_RUNTIME_REFLECTION_KEYS];
    },
    getOwnPropertyDescriptor(_target, prop) {
      return resolveLazyRuntimeDescriptor(prop);
    },
    defineProperty(_target, prop, attributes) {
      if (prop === "process") {
        return false;
      }
      return Reflect.defineProperty(resolveRuntime() as object, prop, attributes);
    },
    deleteProperty(_target, prop) {
      if (prop === "process") {
        return false;
      }
      return Reflect.deleteProperty(resolveRuntime() as object, prop);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolveRuntime() as object);
    },
  });

  if (!generation.registry || !generation.createApi) {
    const bundledProviderOwners = new Map<string, string>();
    for (const manifest of build.manifestRegistry.plugins) {
      if (manifest.origin !== "bundled") {
        continue;
      }
      for (const rawProvider of manifest.providers) {
        if (rawProvider && !bundledProviderOwners.has(rawProvider)) {
          bundledProviderOwners.set(rawProvider, manifest.id);
        }
      }
      for (const rawProvider of Object.keys(manifest.providerLabels ?? {})) {
        if (rawProvider && !bundledProviderOwners.has(rawProvider)) {
          bundledProviderOwners.set(rawProvider, manifest.id);
        }
      }
    }
    const created = createPluginRegistry({
      logger,
      runtime,
      coreGatewayHandlers: options.coreGatewayHandlers as Record<string, GatewayRequestHandler>,
      suppressGlobalCommands: !shouldActivate,
      bundledProviderOwners,
    });
    generation.registry = created.registry;
    generation.createApi = created.createApi;
  }
  const registry = generation.registry;
  const createApi = generation.createApi;

  const { discovery, manifestRegistry } = build;
  if (firstBuild) {
    pushDiagnostics(registry.diagnostics, manifestRegistry.diagnostics);
  }
  warnWhenAllowlistIsOpen({
    logger,
    pluginsEnabled: normalized.enabled,
    allow: normalized.allow,
    warningCacheKey: cacheKey,
    // Keep warning input scoped as well so partial snapshot loads only mention the
    // plugins that were intentionally requested for this registry.
    discoverablePlugins: manifestRegistry.plugins
      .filter((plugin) => !onlyPluginIdSet || onlyPluginIdSet.has(plugin.id))
      .map((plugin) => ({
        id: plugin.id,
        source: plugin.source,
        origin: plugin.origin,
        operatorExtension: plugin.operatorExtension,
      })),
  });
  const provenance = buildProvenanceIndex({
    config: cfg,
    normalizedLoadPaths: normalized.loadPaths,
    env,
  });

  const manifestByRoot = new Map(manifestRegistry.plugins.map((record) => [record.rootDir, record]));
  const orderedCandidates = [...discovery.candidates].toSorted((left, right) => {
    return compareDuplicateCandidateOrder({
      left,
      right,
      manifestByRoot,
      provenance,
      env,
    });
  });

  if (generation.candidateIndex.size === 0) {
    orderedCandidates.forEach((candidate, index) => {
      generation.candidateIndex.set(candidate.rootDir, index);
    });
  }
  const seenIds = generation.seenIds;
  const memorySlot = normalized.slots.memory;

  // [boot trace] Per-plugin load/register timing, for the activating runtime
  // boot AND for the first build of the process, whoever asks for it. The old
  // rule traced the activating boot only, on the assumption that it was the
  // cold load; on a tenant with web search configured the cold load is the
  // secrets preflight's provider snapshot, which ran quiet, and the activating
  // boot then printed `load=2ms` for every plugin: 13.7 s on mai attributed to
  // nothing. Validate and test loads stay quiet. The `loading <id>` line lands
  // BEFORE the heavy module load, so a plugin that blocks the boot is named by
  // the last line before the log gap.
  // The first-build trace is part of the boot instrument and prints only with
  // `PLAYER_ONE_BOOT_MARKS=1`; the activating boot's lines are as they always were.
  const traceBoot = !validateOnly && (shouldActivate || (!firstBuildTraced && isCoreBootTraceEnabled()));
  if (!validateOnly) {
    firstBuildTraced = true;
  }

  for (const candidate of orderedCandidates) {
    const manifestRecord = manifestByRoot.get(candidate.rootDir);
    if (!manifestRecord) {
      continue;
    }
    const pluginId = manifestRecord.id;
    // A root this generation has processed, whatever the outcome, is never
    // touched again: that is the one-registration rule.
    if (generation.processedRoots.has(candidate.rootDir)) {
      continue;
    }
    // A retired plugin id never loads (THE FLIP, chunk 23): its surface is
    // the runtime's own, and a stale copy registering beside it would serve
    // yesterday's bundle. Warn, skip, and move on -- the copy is inert.
    if (RETIRED_PLUGIN_IDS.has(pluginId)) {
      generation.processedRoots.add(candidate.rootDir);
      registry.diagnostics.push({
        level: "warn",
        pluginId,
        source: candidate.source,
        message:
          `retired plugin id "${pluginId}" found at ${candidate.rootDir}; its registrations ` +
          "are the gateway's own since the flip -- the copy was skipped and can be deleted",
      });
      continue;
    }
    // Filter again at import time as a final guard. The earlier manifest filter keeps
    // warnings scoped; this one prevents loading/registering anything outside the scope.
    if (onlyPluginIdSet && !onlyPluginIdSet.has(pluginId)) {
      continue;
    }
    generation.processedRoots.add(candidate.rootDir);
    const existingOrigin = seenIds.get(pluginId);
    if (existingOrigin) {
      const record = createPluginRecord({
        id: pluginId,
        name: manifestRecord.name ?? pluginId,
        description: manifestRecord.description,
        version: manifestRecord.version,
        format: manifestRecord.format,
        bundleFormat: manifestRecord.bundleFormat,
        bundleCapabilities: manifestRecord.bundleCapabilities,
        source: candidate.source,
        rootDir: candidate.rootDir,
        origin: candidate.origin,
        workspaceDir: candidate.workspaceDir,
        enabled: false,
        configSchema: Boolean(manifestRecord.configSchema),
        declaredChannelIds: manifestRecord.channels,
      });
      record.status = "disabled";
      record.error = `overridden by ${existingOrigin} plugin`;
      registry.plugins.push(record);
      continue;
    }

    // An operator extension is on whatever the tenant's plugin settings say, and
    // none of its `plugins.entries` (enabled, config, hooks policy) applies.
    const enableState = candidate.operatorExtension
      ? { enabled: true }
      : resolveEffectiveEnableState({
          id: pluginId,
          origin: candidate.origin,
          config: normalized,
          rootConfig: cfg,
          enabledByDefault: manifestRecord.enabledByDefault,
        });
    const entry = candidate.operatorExtension ? undefined : normalized.entries[pluginId];
    const record = createPluginRecord({
      id: pluginId,
      name: manifestRecord.name ?? pluginId,
      description: manifestRecord.description,
      version: manifestRecord.version,
      format: manifestRecord.format,
      bundleFormat: manifestRecord.bundleFormat,
      bundleCapabilities: manifestRecord.bundleCapabilities,
      source: candidate.source,
      rootDir: candidate.rootDir,
      origin: candidate.origin,
      workspaceDir: candidate.workspaceDir,
      enabled: enableState.enabled,
      configSchema: Boolean(manifestRecord.configSchema),
      declaredChannelIds: manifestRecord.channels,
      declaredProviderIds: manifestRecord.providers,
      declaredProviderAttachments: manifestRecord.providerAttachments,
      declaredProviderReplaces: manifestRecord.providerReplaces,
      declaredConnectionClients: manifestRecord.connectionClients,
    });
    if (candidate.operatorExtension) {
      record.operatorExtension = true;
    }
    record.kind = manifestRecord.kind;
    record.configUiHints = manifestRecord.configUiHints;
    record.configJsonSchema = manifestRecord.configSchema;
    const pushPluginLoadError = (message: string) => {
      record.status = "error";
      record.error = message;
      registry.plugins.push(record);
      seenIds.set(pluginId, candidate.origin);
      registry.diagnostics.push({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: record.error,
      });
    };

    const registrationMode = enableState.enabled
      ? !validateOnly &&
        shouldLoadChannelPluginInSetupRuntime({
          manifestChannels: manifestRecord.channels,
          setupSource: manifestRecord.setupSource,
          startupDeferConfiguredChannelFullLoadUntilAfterListen:
            manifestRecord.startupDeferConfiguredChannelFullLoadUntilAfterListen,
          cfg,
          env,
          preferSetupRuntimeForChannelPlugins,
        })
        ? "setup-runtime"
        : "full"
      : includeSetupOnlyChannelPlugins && !validateOnly && manifestRecord.channels.length > 0
        ? "setup-only"
        : null;

    if (!registrationMode) {
      record.status = "disabled";
      record.error = enableState.reason;
      registry.plugins.push(record);
      seenIds.set(pluginId, candidate.origin);
      continue;
    }
    if (!enableState.enabled) {
      record.status = "disabled";
      record.error = enableState.reason;
    }

    if (record.format === "bundle") {
      const unsupportedCapabilities = (record.bundleCapabilities ?? []).filter(
        (capability) =>
          capability !== "skills" &&
          capability !== "mcpServers" &&
          capability !== "settings" &&
          !(
            (capability === "commands" ||
              capability === "agents" ||
              capability === "outputStyles" ||
              capability === "lspServers") &&
            (record.bundleFormat === "claude" || record.bundleFormat === "cursor")
          ) &&
          !(capability === "hooks" && (record.bundleFormat === "codex" || record.bundleFormat === "claude")),
      );
      for (const capability of unsupportedCapabilities) {
        registry.diagnostics.push({
          level: "warn",
          pluginId: record.id,
          source: record.source,
          message: `bundle capability detected but not wired into Player One yet: ${capability}`,
        });
      }
      if (
        enableState.enabled &&
        record.rootDir &&
        record.bundleFormat &&
        (record.bundleCapabilities ?? []).includes("mcpServers")
      ) {
        const runtimeSupport = inspectBundleMcpRuntimeSupport({
          pluginId: record.id,
          rootDir: record.rootDir,
          bundleFormat: record.bundleFormat,
        });
        for (const message of runtimeSupport.diagnostics) {
          registry.diagnostics.push({
            level: "warn",
            pluginId: record.id,
            source: record.source,
            message,
          });
        }
        if (runtimeSupport.unsupportedServerNames.length > 0) {
          registry.diagnostics.push({
            level: "warn",
            pluginId: record.id,
            source: record.source,
            message:
              "bundle MCP servers use unsupported transports or incomplete configs " +
              `(stdio only today): ${runtimeSupport.unsupportedServerNames.join(", ")}`,
          });
        }
      }
      registry.plugins.push(record);
      seenIds.set(pluginId, candidate.origin);
      continue;
    }
    // Fast-path bundled memory plugins that are guaranteed disabled by slot policy.
    // This avoids opening/importing heavy memory plugin modules that will never register.
    if (registrationMode === "full" && candidate.origin === "bundled" && manifestRecord.kind === "memory") {
      const earlyMemoryDecision = resolveMemorySlotDecision({
        id: record.id,
        kind: "memory",
        slot: memorySlot,
        selectedId: generation.selectedMemoryPluginId,
      });
      if (!earlyMemoryDecision.enabled) {
        record.enabled = false;
        record.status = "disabled";
        record.error = earlyMemoryDecision.reason;
        registry.plugins.push(record);
        seenIds.set(pluginId, candidate.origin);
        continue;
      }
    }

    if (!manifestRecord.configSchema) {
      pushPluginLoadError("missing config schema");
      continue;
    }

    const pluginRoot = safeRealpathOrResolve(candidate.rootDir);
    const loadSource =
      (registrationMode === "setup-only" || registrationMode === "setup-runtime") && manifestRecord.setupSource
        ? manifestRecord.setupSource
        : candidate.source;
    const opened = openBoundaryFileSync({
      absolutePath: loadSource,
      rootPath: pluginRoot,
      boundaryLabel: "plugin root",
      rejectHardlinks: candidate.origin !== "bundled",
      skipLexicalRootCheck: true,
    });
    if (!opened.ok) {
      pushPluginLoadError("plugin entry path escapes plugin root or fails alias checks");
      continue;
    }
    const safeSource = opened.path;
    fs.closeSync(opened.fd);

    const rssBeforeLoad = process.memoryUsage().rss;
    const loadStartHr = process.hrtime.bigint();
    if (traceBoot) {
      logger.info(
        `[plugins] +${Math.round(process.uptime() * 1000)}ms loading ${record.id} ` +
          `(origin=${candidate.origin}, format=${record.format})`,
      );
    }

    let mod: PlayerOnePluginModule | null = null;
    try {
      if (candidate.origin === "bundled" && shouldPreferNativeJiti(safeSource)) {
        // A bundled entry that ships compiled is Node's to load, with no jiti
        // and no jiti fallback (#824). jiti's tryNative only handed it to this
        // same require, after building the whole SDK alias map for it on every
        // load pass, and it put Node's module loading under `jitiRequire` in
        // the boot profile. When Node refuses the entry (a top-level await),
        // jiti's fallback transpiled it and the runtime dist chunks it imports
        // into a second module graph, then failed anyway: Node's own error is
        // the useful one. Source (.ts) entries and installed plugins, which do
        // need the aliases and the transform, keep the jiti path below.
        mod = nativeRequire(safeSource) as PlayerOnePluginModule;
      } else if (candidate.operatorExtension && shouldPreferNativeJiti(safeSource)) {
        // Pre-compiled ESM/CJS operator packs load natively through Node's
        // require with a root-confined `module.registerHooks` SDK resolver on
        // built dist runtimes — zero Jiti overhead and zero event-loop stalls.
        const { hooksInstalled, hasCompiledSdk } = registerNativeOperatorSdkRoot({
          rootDir: pluginRoot,
        });
        if (hooksInstalled && hasCompiledSdk) {
          mod = nativeRequire(safeSource) as PlayerOnePluginModule;
        } else {
          try {
            mod = nativeRequire(safeSource) as PlayerOnePluginModule;
          } catch (nativeErr) {
            const code = (nativeErr as { code?: string } | null)?.code;
            if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
              mod = getJiti(safeSource, { includeOperatorOnly: true })(safeSource) as PlayerOnePluginModule;
            } else {
              throw nativeErr;
            }
          }
        }
      } else if (safeSource.endsWith(".cjs")) {
        try {
          mod = nativeRequire(safeSource) as PlayerOnePluginModule;
        } catch {
          // Fall back to jiti for .cjs entries native require cannot handle
          // (e.g. bare specifiers that only resolve through the alias map).
          mod = getJiti(safeSource)(safeSource) as PlayerOnePluginModule;
        }
      } else {
        const vitestBundled =
          candidate.origin === "bundled" && !candidate.operatorExtension
            ? resolveVitestBundledPluginModule(safeSource)
            : undefined;
        if (vitestBundled !== undefined) {
          mod = vitestBundled as PlayerOnePluginModule;
        } else {
          if (candidate.origin === "bundled") {
            checkVitestSourcePluginLoad({ pluginId: record.id, source: safeSource });
          }
          mod = getJiti(safeSource, { includeOperatorOnly: Boolean(candidate.operatorExtension) })(
            safeSource,
          ) as PlayerOnePluginModule;
        }
      }
    } catch (err) {
      recordPluginError({
        logger,
        registry,
        record,
        seenIds,
        pluginId,
        origin: candidate.origin,
        error: err,
        logPrefix: `[plugins] ${record.id} failed to load from ${record.source}: `,
        diagnosticMessagePrefix: "failed to load plugin: ",
        fatalOnCriticalActivation: shouldActivate && !validateOnly,
      });
      continue;
    }
    const loadMs = Number(process.hrtime.bigint() - loadStartHr) / 1e6;
    if (traceBoot) {
      const rssAfterLoad = process.memoryUsage().rss;
      logger.info(
        `[plugins] +${Math.round(process.uptime() * 1000)}ms loaded ${record.id} ` +
          `load=${loadMs.toFixed(0)}ms rssΔ=${fmtMbDelta(rssAfterLoad - rssBeforeLoad)} ` +
          `rss=${fmtMb(rssAfterLoad)}`,
      );
    }

    if ((registrationMode === "setup-only" || registrationMode === "setup-runtime") && manifestRecord.setupSource) {
      const setupRegistration = resolveSetupChannelRegistration(mod);
      if (setupRegistration.plugin) {
        if (setupRegistration.plugin.id && setupRegistration.plugin.id !== record.id) {
          pushPluginLoadError(
            `plugin id mismatch (config uses "${record.id}", setup export uses "${setupRegistration.plugin.id}")`,
          );
          continue;
        }
        const api = createApi(record, {
          config: cfg,
          pluginConfig: {},
          hookPolicy: entry?.hooks,
          registrationMode,
        });
        api.registerChannel(setupRegistration.plugin);
        if (traceBoot) {
          logger.info(
            `[plugins] +${Math.round(process.uptime() * 1000)}ms activated ${record.id} ` +
              `load=${loadMs.toFixed(0)}ms (channel-setup)`,
          );
        }
        registry.plugins.push(record);
        seenIds.set(pluginId, candidate.origin);
        continue;
      }
    }

    const resolved = resolvePluginModuleExport(mod);
    const definition = resolved.definition;
    const register = resolved.register;

    if (definition?.id && definition.id !== record.id) {
      pushPluginLoadError(`plugin id mismatch (config uses "${record.id}", export uses "${definition.id}")`);
      continue;
    }

    record.name = definition?.name ?? record.name;
    record.description = definition?.description ?? record.description;
    record.version = definition?.version ?? record.version;
    const manifestKind = record.kind as string | undefined;
    const exportKind = definition?.kind as string | undefined;
    if (manifestKind && exportKind && exportKind !== manifestKind) {
      registry.diagnostics.push({
        level: "warn",
        pluginId: record.id,
        source: record.source,
        message: `plugin kind mismatch (manifest uses "${manifestKind}", export uses "${exportKind}")`,
      });
    }
    record.kind = definition?.kind ?? record.kind;

    if (record.kind === "memory" && memorySlot === record.id) {
      generation.memorySlotMatched = true;
    }

    if (registrationMode === "full") {
      const memoryDecision = resolveMemorySlotDecision({
        id: record.id,
        kind: record.kind,
        slot: memorySlot,
        selectedId: generation.selectedMemoryPluginId,
      });

      if (!memoryDecision.enabled) {
        record.enabled = false;
        record.status = "disabled";
        record.error = memoryDecision.reason;
        registry.plugins.push(record);
        seenIds.set(pluginId, candidate.origin);
        continue;
      }

      if (memoryDecision.selected && record.kind === "memory") {
        generation.selectedMemoryPluginId = record.id;
      }
    }

    const validatedConfig = validatePluginConfig({
      schema: manifestRecord.configSchema,
      cacheKey: manifestRecord.schemaCacheKey,
      value: candidate.operatorExtension ? candidate.operatorConfig : entry?.config,
    });

    if (!validatedConfig.ok) {
      logger.error(`[plugins] ${record.id} invalid config: ${validatedConfig.errors?.join(", ")}`);
      pushPluginLoadError(`invalid config: ${validatedConfig.errors?.join(", ")}`);
      continue;
    }

    if (validateOnly) {
      registry.plugins.push(record);
      seenIds.set(pluginId, candidate.origin);
      continue;
    }

    if (typeof register !== "function") {
      logger.error(`[plugins] ${record.id} missing register/activate export`);
      pushPluginLoadError("plugin export missing register/activate");
      continue;
    }

    const api = createApi(record, {
      config: cfg,
      pluginConfig: validatedConfig.value,
      hookPolicy: entry?.hooks,
      registrationMode,
    });
    const previousMemoryPromptBuilder = getMemoryPromptSectionBuilder();

    try {
      const registerStartHr = process.hrtime.bigint();
      const result = register(api);
      const registerMs = Number(process.hrtime.bigint() - registerStartHr) / 1e6;
      if (result && typeof result.then === "function") {
        registry.diagnostics.push({
          level: "warn",
          pluginId: record.id,
          source: record.source,
          message: "plugin register returned a promise; async registration is ignored",
        });
      }
      // Snapshot loads should not replace process-global runtime prompt state.
      if (!shouldActivate) {
        restoreMemoryPromptSection(previousMemoryPromptBuilder);
      }
      registry.plugins.push(record);
      seenIds.set(pluginId, candidate.origin);
      if (traceBoot) {
        const rssAfterRegister = process.memoryUsage().rss;
        logger.info(
          `[plugins] +${Math.round(process.uptime() * 1000)}ms activated ${record.id} ` +
            `load=${loadMs.toFixed(0)}ms register=${registerMs.toFixed(0)}ms ` +
            `rssΔ=${fmtMbDelta(rssAfterRegister - rssBeforeLoad)} rss=${fmtMb(rssAfterRegister)}`,
        );
      }
    } catch (err) {
      restoreMemoryPromptSection(previousMemoryPromptBuilder);
      recordPluginError({
        logger,
        registry,
        record,
        seenIds,
        pluginId,
        origin: candidate.origin,
        error: err,
        logPrefix: `[plugins] ${record.id} failed during register from ${record.source}: `,
        diagnosticMessagePrefix: "plugin failed during register: ",
        fatalOnCriticalActivation: shouldActivate && !validateOnly,
      });
    }
  }

  // Scoped snapshot loads may intentionally omit the configured memory plugin, so only
  // emit the missing-memory diagnostic for full registry loads.
  if (!onlyPluginIdSet && typeof memorySlot === "string" && !generation.memorySlotMatched) {
    registry.diagnostics.push({
      level: "warn",
      message: `memory slot plugin not found or not marked as memory: ${memorySlot}`,
    });
  }

  warnAboutUntrackedLoadedPlugins({
    registry,
    provenance,
    logger,
    env,
  });

  if (!onlyPluginIdSet) {
    generation.complete = true;
  }
}

/**
 * The view of a generation one caller sees: the plugins it asked for and
 * nothing else, with the registration ENTRIES shared (the same tool
 * factories, hook handlers, routes and method handlers, so a hook runner or
 * a tool list built from any view is the one built from the generation), and
 * the core-method refusal applied for a caller that owns core handlers.
 */
function buildRegistryView(
  generation: PluginGeneration,
  params: { onlyPluginIds?: string[]; coreGatewayHandlers?: Record<string, GatewayRequestHandler> },
): PluginRegistry {
  const full = generation.registry ?? createEmptyPluginRegistry();
  const scope = params.onlyPluginIds ? new Set(params.onlyPluginIds) : null;
  const keep = (pluginId: string | undefined) => !scope || (pluginId !== undefined && scope.has(pluginId));
  const order = (record: PluginRecord) =>
    generation.candidateIndex.get(record.rootDir ?? "") ?? Number.MAX_SAFE_INTEGER;
  const plugins = full.plugins
    .filter((record) => keep(record.id))
    .toSorted((left, right) => order(left) - order(right));
  const coreMethods = new Set(Object.keys(params.coreGatewayHandlers ?? {}));
  const diagnostics = full.diagnostics.filter(
    (diagnostic) => diagnostic.pluginId === undefined || keep(diagnostic.pluginId),
  );
  const gatewayHandlers: GatewayRequestHandlers = {};
  const gatewayMethodScopes: Record<string, PluginGatewayMethodScope> = {};
  for (const record of plugins) {
    for (const method of record.gatewayMethods) {
      // A caller that owns core handlers the registration never saw (a
      // generation a snapshot built first) gets the same refusal, by name.
      if (coreMethods.has(method)) {
        diagnostics.push({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `gateway method already registered: ${method}`,
        });
        continue;
      }
      const handler = full.gatewayHandlers[method];
      if (handler) {
        gatewayHandlers[method] = handler;
        const declaredScope = full.gatewayMethodScopes?.[method];
        if (declaredScope) {
          gatewayMethodScopes[method] = declaredScope;
        }
      }
    }
  }
  return {
    ...full,
    plugins,
    tools: full.tools.filter((entry) => keep(entry.pluginId)),
    hooks: full.hooks.filter((entry) => keep(entry.pluginId)),
    typedHooks: full.typedHooks.filter((entry) => keep(entry.pluginId)),
    channels: full.channels.filter((entry) => keep(entry.pluginId)),
    channelSetups: full.channelSetups.filter((entry) => keep(entry.pluginId)),
    providers: full.providers.filter((entry) => keep(entry.pluginId)),
    providerAttachments: (full.providerAttachments ?? []).filter((entry) => keep(entry.pluginId)),
    connectionClients: (full.connectionClients ?? []).filter((entry) => keep(entry.pluginId)),
    speechProviders: full.speechProviders.filter((entry) => keep(entry.pluginId)),
    mediaUnderstandingProviders: full.mediaUnderstandingProviders.filter((entry) => keep(entry.pluginId)),
    imageGenerationProviders: full.imageGenerationProviders.filter((entry) => keep(entry.pluginId)),
    webSearchProviders: full.webSearchProviders.filter((entry) => keep(entry.pluginId)),
    gatewayHandlers,
    gatewayMethodScopes,
    httpRoutes: full.httpRoutes.filter((entry) => keep(entry.pluginId)),
    cliRegistrars: full.cliRegistrars.filter((entry) => keep(entry.pluginId)),
    services: full.services.filter((entry) => keep(entry.pluginId)),
    commands: full.commands.filter((entry) => keep(entry.pluginId)),
    conversationBindingResolvedHandlers: full.conversationBindingResolvedHandlers.filter((entry) =>
      keep(entry.pluginId),
    ),
    diagnostics,
  };
}

/**
 * Discover once, and key the generation on WHAT WAS FOUND plus what decides
 * how it registers: the candidate set (root, origin, source, workspace), the
 * normalised plugins config (enable state, hook policy, per-plugin config),
 * the install records and the two channel-mode flags. Two callers whose inputs
 * differ only in a workspace that holds no plugins of its own, or in a binding
 * flag, or in a scope, resolve to the same generation -- which is what makes
 * "once per process" hold across agents and turns, not only across the boot's
 * four passes.
 */
function discoverForGeneration(options: PluginLoadOptions, cfg: PlayerOneConfig, env: NodeJS.ProcessEnv) {
  const normalized = normalizePluginsConfig(cfg.plugins);
  // `cache: false` asks for fresh discovery only from a caller that ACTIVATES
  // (a plugin installed since the last build). A snapshot must pass it (see
  // loadPlayerOnePlugins), and there it means only "do not keep this load's
  // result": discovery and the manifest registry keep their caches, whose
  // freshness the explicit clears own. Passing it through made every provider
  // lookup re-walk every plugin root and re-read every manifest (#824).
  const discoveryCache = options.cache === false && options.activate !== false ? false : undefined;
  const discovery = discoverPlayerOnePlugins({
    workspaceDir: options.workspaceDir,
    extraPaths: normalized.loadPaths,
    cache: discoveryCache,
    env,
  });
  const manifestRegistry = loadPluginManifestRegistry({
    config: cfg,
    workspaceDir: options.workspaceDir,
    cache: discoveryCache,
    env,
    candidates: discovery.candidates,
    diagnostics: discovery.diagnostics,
  });
  const candidateSet = discovery.candidates
    .map(
      (candidate) =>
        `${candidate.rootDir}|${candidate.origin}|${candidate.operatorExtension ? "op" : ""}|${candidate.source}|${candidate.workspaceDir ?? ""}`,
    )
    .toSorted()
    .join(",");
  const generationKey = `${buildCacheKey({
    plugins: normalized,
    installs: cfg.plugins?.installs,
    env,
    includeSetupOnlyChannelPlugins: options.includeSetupOnlyChannelPlugins === true,
    preferSetupRuntimeForChannelPlugins: options.preferSetupRuntimeForChannelPlugins === true,
  })}::set=${candidateSet}`;
  return { discovery, manifestRegistry, generationKey };
}

function syncOperatorPluginRegistrationsFromRegistry(registry: PluginRegistry): void {
  for (const record of registry.plugins) {
    if (record.operatorExtension !== true || !record.rootDir) {
      continue;
    }
    const providers =
      record.status === "loaded"
        ? registry.providers.filter((entry) => entry.pluginId === record.id).map((entry) => entry.provider.id)
        : [];
    const providerReplaces =
      record.status === "loaded"
        ? registry.providers
            .filter((entry) => entry.pluginId === record.id && entry.replacesExisting === true)
            .map((entry) => entry.provider.id)
        : [];
    const providerAttachments =
      record.status === "loaded"
        ? (registry.providerAttachments ?? [])
            .filter((entry) => entry.pluginId === record.id)
            .map((entry) => entry.attachment.providerId)
        : [];
    recordOperatorPluginRegistration({
      pluginId: record.id,
      rootDir: record.rootDir,
      providers,
      providerReplaces,
      providerAttachments,
    });
  }
}

function hasExplicitRuntime(options: PluginLoadOptions): boolean {
  const runtime = options.runtimeOptions;
  return Boolean(runtime?.subagent || runtime?.sessionInput || runtime?.connections);
}

export function loadPlayerOnePlugins(options: PluginLoadOptions = {}): PluginRegistry {
  // Snapshot (non-activating) loads must disable the cache to avoid storing a registry
  // whose commands were never globally registered.
  if (options.activate === false && options.cache !== false) {
    throw new Error("loadPlayerOnePlugins: activate:false requires cache:false to prevent command registry divergence");
  }
  const env = options.env ?? process.env;
  const cfg = applyTestPluginDefaults(options.config ?? {}, env);
  const validateOnly = options.mode === "validate";
  const onlyPluginIds = normalizeScopedPluginIds(options.onlyPluginIds);
  const shouldActivate = options.activate !== false;
  const { discovery, manifestRegistry, generationKey } = discoverForGeneration(options, cfg, env);
  const coreGatewayHandlers = options.coreGatewayHandlers;

  // A validation pass registers nothing, and an explicit runtime (tests hand
  // one in) is a different api surface: both register into a private,
  // uncached generation exactly as they always did.
  if (validateOnly || hasExplicitRuntime(options)) {
    const installGlobals = shouldActivate && !validateOnly;
    const generation = createGeneration(generationKey, installGlobals);
    registerCandidates(options, {
      cacheKey: generationKey,
      installGlobals,
      scopedIds: onlyPluginIds,
      generation,
      discovery,
      manifestRegistry,
    });
    const registry = buildRegistryView(generation, { onlyPluginIds, coreGatewayHandlers });
    if (!validateOnly) {
      syncOperatorPluginRegistrationsFromRegistry(registry);
    }
    maybeThrowOnPluginLoadError(registry, options.throwOnLoadError);
    if (installGlobals) {
      activatePluginRegistry(registry, `${generationKey}::private`, cfg);
    }
    return registry;
  }

  let generation = getCachedGeneration(generationKey);
  // An activating caller with `cache: false` asks for fresh discovery (a plugin
  // installed since the last build); an activating caller against a generation
  // a snapshot built rebuilds it, with the globals installed this time.
  if (!generation || (shouldActivate && (options.cache === false || !generation.globalsInstalled))) {
    generation = createGeneration(generationKey, shouldActivate);
    setCachedGeneration(generationKey, generation);
  }
  const known = new Set((generation.registry?.plugins ?? []).map((record) => record.id));
  const missing = onlyPluginIds ? onlyPluginIds.some((id) => !known.has(id)) : !generation.complete;
  if (missing) {
    registerCandidates(options, {
      cacheKey: generationKey,
      installGlobals: generation.globalsInstalled,
      scopedIds: onlyPluginIds,
      generation,
      discovery,
      manifestRegistry,
    });
    generation.memoryPromptBuilder = getMemoryPromptSectionBuilder();
    generation.views.clear();
  }

  const viewKey = `${generationKey}::scope=${onlyPluginIds?.join(",") ?? "*"}::core=${coreGatewayHandlers ? "1" : "0"}`;
  let view = generation.views.get(viewKey);
  if (!view) {
    view = buildRegistryView(generation, { onlyPluginIds, coreGatewayHandlers });
    // A non-activating caller that opted out of every cache gets a fresh view
    // object each time, as it got a fresh registry before; nothing was
    // re-registered to make it.
    if (options.cache !== false || options.cacheProviderSnapshot === true) {
      generation.views.set(viewKey, view);
    }
  }
  syncOperatorPluginRegistrationsFromRegistry(view);
  maybeThrowOnPluginLoadError(view, options.throwOnLoadError);
  if (shouldActivate) {
    restoreMemoryPromptSection(generation.memoryPromptBuilder);
    activatePluginRegistry(view, viewKey, cfg);
  }
  return view;
}

setOperatorPluginRegistrationResolver((params) => {
  if (params.pluginIds.length === 0) {
    return;
  }
  loadPlayerOnePlugins({
    config: params.config as PluginLoadOptions["config"],
    workspaceDir: params.workspaceDir,
    env: params.env,
    onlyPluginIds: params.pluginIds,
    activate: false,
    cache: false,
    cacheProviderSnapshot: true,
  });
});

function safeRealpathOrResolve(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

// Boot-trace formatters: bytes -> "123.4MB" (absolute) and "+12.3MB"/"-4.5MB"
// (signed delta). Used by the per-plugin load/register timing logs above.
function fmtMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function fmtMbDelta(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${mb >= 0 ? "+" : ""}${mb.toFixed(1)}MB`;
}

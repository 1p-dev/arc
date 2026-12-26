import fs from "node:fs";
import path from "node:path";
import { isSamePath, isWithin } from "../canon/paths.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveUserPath } from "../utils.js";
import { resolveRuntimeServiceVersion } from "../version.js";
import { loadBundleManifest } from "./bundle-manifest.js";
import { normalizePluginsConfig, type NormalizedPluginsConfig } from "./config-state.js";
import { clearPluginDiscoveryCache, discoverPlayerOnePlugins, type PluginCandidate } from "./discovery.js";
import { loadPluginManifest, type PluginManifest } from "./manifest.js";
import { checkMinHostVersion } from "./min-host-version.js";
import { getOperatorExtensions } from "./operator-extensions/state.js";
import { safeRealpathSync } from "./path-safety.js";
import { resolvePluginCacheInputs } from "./roots.js";
import type {
  PluginBundleFormat,
  PluginConfigUiHint,
  PluginDiagnostic,
  PluginFormat,
  PluginKind,
  PluginOrigin,
} from "./types.js";

type SeenIdEntry = {
  candidate: PluginCandidate;
  recordIndex: number;
};

// Canonicalize identical physical plugin roots with the most explicit source.
// This only applies when multiple candidates resolve to the same on-disk plugin.
const PLUGIN_ORIGIN_RANK: Readonly<Record<PluginOrigin, number>> = {
  config: 0,
  workspace: 1,
  global: 2,
  bundled: 3,
};

export type PluginManifestRecord = {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  enabledByDefault?: boolean;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  bundleCapabilities?: string[];
  kind?: PluginKind;
  channels: string[];
  providers: string[];
  providerAttachments?: string[];
  providerReplaces?: string[];
  connectionClients?: string[];
  /** Loaded from the install's trusted operator folder (plugins/operator-extensions). */
  operatorExtension?: true;
  providerAuthEnvVars?: Record<string, string[]>;
  providerCatalogWithoutAuth?: boolean;
  providerMessagesForward?: boolean;
  providerResponsesForward?: boolean;
  providerMissingAuthMessage?: boolean;
  providerConnectChecks?: boolean;
  providerLabels?: Record<string, string>;
  providerUsage?: PluginManifest["providerUsage"];
  providerSignIn?: PluginManifest["providerSignIn"];
  providerAgentUse?: PluginManifest["providerAgentUse"];
  providerAccounts?: PluginManifest["providerAccounts"];
  providerRouter?: PluginManifest["providerRouter"];
  providerAuthChoices?: PluginManifest["providerAuthChoices"];
  connectCards?: PluginManifest["connectCards"];
  uiMeta?: PluginManifest["uiMeta"];
  skills: string[];
  settingsFiles?: string[];
  hooks: string[];
  origin: PluginOrigin;
  workspaceDir?: string;
  rootDir: string;
  source: string;
  setupSource?: string;
  startupDeferConfiguredChannelFullLoadUntilAfterListen?: boolean;
  startupRegisterChannelBeforeConfigured?: boolean;
  manifestPath: string;
  schemaCacheKey?: string;
  configSchema?: Record<string, unknown>;
  configUiHints?: Record<string, PluginConfigUiHint>;
  channelCatalogMeta?: {
    id: string;
    preferOver?: string[];
  };
};

export type PluginManifestRegistry = {
  plugins: PluginManifestRecord[];
  diagnostics: PluginDiagnostic[];
};

const MANIFEST_READ_ERROR_PREFIXES = [
  "failed to read extensions dir:",
  "failed to parse plugin manifest:",
  "unsafe plugin manifest path:",
  "failed to read plugin manifest:",
] as const;

/** True when plugin discovery or manifest loading reported an I/O or read failure on an existing path. */
export function hasExtensionsDirReadError(diagnostics: readonly PluginDiagnostic[] | undefined): boolean {
  if (!diagnostics || diagnostics.length === 0) {
    return false;
  }
  return diagnostics.some((diag) => MANIFEST_READ_ERROR_PREFIXES.some((prefix) => diag.message.startsWith(prefix)));
}

const registryCache = new Map<string, { expiresAt: number; registry: PluginManifestRegistry }>();
const MANIFEST_REGISTRY_GENERATION_KEY = Symbol.for("player-one.plugins.manifest-registry-generation");

type ManifestRegistryGenerationBox = {
  value: number;
  expiresAt: number;
};

function manifestRegistryGenerationBox(): ManifestRegistryGenerationBox {
  return resolveGlobalSingleton<ManifestRegistryGenerationBox>(MANIFEST_REGISTRY_GENERATION_KEY, () => ({
    value: 0,
    expiresAt: 0,
  }));
}

function bumpManifestRegistryGeneration(expiresAt = 0): void {
  const box = manifestRegistryGenerationBox();
  box.value += 1;
  box.expiresAt = expiresAt;
}

// Freshness is owned by the explicit clears below (install/enable/disable
// flows call clearPluginManifestRegistryCache; out-of-process installs
// restart the runtime via the plugins.* restart-class config reload), so the
// TTL only bounds staleness for unsignalled external edits. The old 1s TTL
// made the boot-time per-workspace skill/watcher train miss on almost every
// call (#234).
const DEFAULT_MANIFEST_CACHE_MS = 60_000;
const READ_ERROR_MANIFEST_CACHE_MS = 3_000;

export function clearPluginManifestRegistryCache(): void {
  registryCache.clear();
  bumpManifestRegistryGeneration();
  // A manifest rebuild re-runs discovery; with the long discovery TTL a
  // manifest clear must invalidate the cached candidates too, or the rebuild
  // reads stale discovery (the install/uninstall flows call only this).
  clearPluginDiscoveryCache();
}

function resolveManifestCacheMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PLAYER_ONE_PLUGIN_MANIFEST_CACHE_MS?.trim();
  if (raw === "" || raw === "0") {
    return 0;
  }
  if (!raw) {
    return DEFAULT_MANIFEST_CACHE_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_MANIFEST_CACHE_MS;
  }
  return Math.max(0, parsed);
}

function shouldUseManifestCache(env: NodeJS.ProcessEnv): boolean {
  const disabled = env.PLAYER_ONE_DISABLE_PLUGIN_MANIFEST_CACHE?.trim();
  if (disabled) {
    return false;
  }
  return resolveManifestCacheMs(env) > 0;
}

function buildCacheKey(params: {
  workspaceDir?: string;
  plugins: NormalizedPluginsConfig;
  env: NodeJS.ProcessEnv;
}): string {
  const { roots, loadPaths } = resolvePluginCacheInputs({
    workspaceDir: params.workspaceDir,
    loadPaths: params.plugins.loadPaths,
    env: params.env,
  });
  const workspaceKey = roots.workspace ?? "";
  const configExtensionsRoot = roots.global;
  const bundledRoot = roots.stock ?? "";
  const runtimeServiceVersion = resolveRuntimeServiceVersion(params.env);
  const operatorKey = getOperatorExtensions()
    .packages.filter((pkg) => pkg.hasCode)
    .map((pkg) => `${pkg.id}@${pkg.root}`)
    .join(",");
  // The manifest registry only depends on where plugins are discovered from (workspace + load paths).
  // It does not depend on allow/deny/entries enable-state, so exclude those for higher cache hit rates.
  return `${workspaceKey}::${configExtensionsRoot}::${bundledRoot}::${runtimeServiceVersion}::${operatorKey}::${JSON.stringify(loadPaths)}`;
}

function safeStatMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function normalizeManifestLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function isCompatiblePluginIdHint(idHint: string | undefined, manifestId: string): boolean {
  const normalizedHint = idHint?.trim();
  if (!normalizedHint) {
    return true;
  }
  if (normalizedHint === manifestId) {
    return true;
  }
  return (
    normalizedHint === `${manifestId}-provider` ||
    manifestId === `${normalizedHint}-provider` ||
    normalizedHint === `${manifestId}-plugin` ||
    normalizedHint === `${manifestId}-sandbox` ||
    normalizedHint === `${manifestId}-media-understanding`
  );
}

function buildRecord(params: {
  manifest: PluginManifest;
  candidate: PluginCandidate;
  manifestPath: string;
  schemaCacheKey?: string;
  configSchema?: Record<string, unknown>;
}): PluginManifestRecord {
  return {
    id: params.manifest.id,
    name: normalizeManifestLabel(params.manifest.name) ?? params.candidate.packageName,
    description: normalizeManifestLabel(params.manifest.description) ?? params.candidate.packageDescription,
    version: normalizeManifestLabel(params.manifest.version) ?? params.candidate.packageVersion,
    enabledByDefault: params.manifest.enabledByDefault === true ? true : undefined,
    format: params.candidate.format ?? "player-one",
    bundleFormat: params.candidate.bundleFormat,
    kind: params.manifest.kind,
    channels: params.manifest.channels ?? [],
    providers: params.manifest.providers ?? [],
    ...(params.manifest.providerAttachments ? { providerAttachments: params.manifest.providerAttachments } : {}),
    ...(params.manifest.providerReplaces ? { providerReplaces: params.manifest.providerReplaces } : {}),
    ...(params.manifest.connectionClients ? { connectionClients: params.manifest.connectionClients } : {}),
    ...(params.candidate.operatorExtension ? { operatorExtension: true as const } : {}),
    providerAuthEnvVars: params.manifest.providerAuthEnvVars,
    providerCatalogWithoutAuth: params.manifest.providerCatalogWithoutAuth === true ? true : undefined,
    providerMessagesForward: params.manifest.providerMessagesForward === true ? true : undefined,
    providerResponsesForward: params.manifest.providerResponsesForward === true ? true : undefined,
    providerMissingAuthMessage: params.manifest.providerMissingAuthMessage === true ? true : undefined,
    providerConnectChecks: params.manifest.providerConnectChecks === true ? true : undefined,
    providerLabels: params.manifest.providerLabels,
    providerUsage: params.manifest.providerUsage,
    providerSignIn: params.manifest.providerSignIn,
    providerAgentUse: params.manifest.providerAgentUse,
    ...(params.manifest.providerAccounts ? { providerAccounts: params.manifest.providerAccounts } : {}),
    providerRouter: params.manifest.providerRouter,
    providerAuthChoices: params.manifest.providerAuthChoices,
    ...(params.manifest.connectCards ? { connectCards: params.manifest.connectCards } : {}),
    ...(params.manifest.uiMeta ? { uiMeta: params.manifest.uiMeta } : {}),
    skills: params.manifest.skills ?? [],
    settingsFiles: [],
    hooks: [],
    origin: params.candidate.origin,
    workspaceDir: params.candidate.workspaceDir,
    rootDir: params.candidate.rootDir,
    source: params.candidate.source,
    setupSource: params.candidate.setupSource,
    startupDeferConfiguredChannelFullLoadUntilAfterListen:
      params.candidate.packageManifest?.startup?.deferConfiguredChannelFullLoadUntilAfterListen === true,
    startupRegisterChannelBeforeConfigured:
      params.candidate.packageManifest?.startup?.registerChannelBeforeConfigured === true,
    manifestPath: params.manifestPath,
    schemaCacheKey: params.schemaCacheKey,
    configSchema: params.configSchema,
    configUiHints: params.manifest.uiHints,
    ...(params.candidate.packageManifest?.channel?.id
      ? {
          channelCatalogMeta: {
            id: params.candidate.packageManifest.channel.id,
            ...(params.candidate.packageManifest.channel.preferOver
              ? { preferOver: params.candidate.packageManifest.channel.preferOver }
              : {}),
          },
        }
      : {}),
  };
}

function buildBundleRecord(params: {
  manifest: {
    id: string;
    name?: string;
    description?: string;
    version?: string;
    skills: string[];
    settingsFiles?: string[];
    hooks: string[];
    capabilities: string[];
  };
  candidate: PluginCandidate;
  manifestPath: string;
}): PluginManifestRecord {
  return {
    id: params.manifest.id,
    name: normalizeManifestLabel(params.manifest.name) ?? params.candidate.idHint,
    description: normalizeManifestLabel(params.manifest.description),
    version: normalizeManifestLabel(params.manifest.version),
    format: "bundle",
    bundleFormat: params.candidate.bundleFormat,
    bundleCapabilities: params.manifest.capabilities,
    channels: [],
    providers: [],
    skills: params.manifest.skills ?? [],
    settingsFiles: params.manifest.settingsFiles ?? [],
    hooks: params.manifest.hooks ?? [],
    origin: params.candidate.origin,
    workspaceDir: params.candidate.workspaceDir,
    rootDir: params.candidate.rootDir,
    source: params.candidate.source,
    manifestPath: params.manifestPath,
    schemaCacheKey: undefined,
    configSchema: undefined,
    configUiHints: undefined,
  };
}

function matchesInstalledPluginRecord(params: {
  pluginId: string;
  candidate: PluginCandidate;
  config?: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
}): boolean {
  if (params.candidate.origin !== "global") {
    return false;
  }
  const record = params.config?.plugins?.installs?.[params.pluginId];
  if (!record) {
    return false;
  }
  const candidateSource = resolveUserPath(params.candidate.source, params.env);
  const trackedPaths = [record.installPath, record.sourcePath]
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => resolveUserPath(entry, params.env));
  if (trackedPaths.length === 0) {
    return false;
  }
  // Spelling-aware: the tracked paths are PERSISTED in `plugins.installs`
  // while the candidate source is DERIVED from the config home. Raw, an
  // explicitly installed plugin is judged not to match its own install record
  // after the 2026-09-02 spelling flip.
  return trackedPaths.some((trackedPath) => {
    return isSamePath(trackedPath, candidateSource) || isWithin(trackedPath, candidateSource);
  });
}

function resolveDuplicatePrecedenceRank(params: {
  pluginId: string;
  candidate: PluginCandidate;
  config?: PlayerOneConfig;
  env: NodeJS.ProcessEnv;
}): number {
  if (params.candidate.operatorExtension) {
    // The install's operator extension outranks every copy of its id.
    return -1;
  }
  if (params.candidate.origin === "config") {
    return 0;
  }
  if (
    params.candidate.origin === "global" &&
    matchesInstalledPluginRecord({
      pluginId: params.pluginId,
      candidate: params.candidate,
      config: params.config,
      env: params.env,
    })
  ) {
    return 1;
  }
  if (params.candidate.origin === "bundled") {
    // Bundled plugin ids are reserved unless the operator explicitly overrides them.
    return 2;
  }
  if (params.candidate.origin === "workspace") {
    return 3;
  }
  return 4;
}

export function loadPluginManifestRegistry(
  params: {
    config?: PlayerOneConfig;
    workspaceDir?: string;
    cache?: boolean;
    env?: NodeJS.ProcessEnv;
    candidates?: PluginCandidate[];
    diagnostics?: PluginDiagnostic[];
  } = {},
): PluginManifestRegistry {
  const config = params.config ?? {};
  const normalized = normalizePluginsConfig(config.plugins);
  const env = params.env ?? process.env;
  const cacheKey = buildCacheKey({ workspaceDir: params.workspaceDir, plugins: normalized, env });
  const cacheEnabled = params.cache !== false && shouldUseManifestCache(env);
  if (cacheEnabled) {
    const cached = registryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      manifestRegistryGenerationBox().expiresAt = cached.expiresAt;
      return cached.registry;
    }
  }

  const discovery = params.candidates
    ? {
        candidates: params.candidates,
        diagnostics: params.diagnostics ?? [],
      }
    : discoverPlayerOnePlugins({
        workspaceDir: params.workspaceDir,
        extraPaths: normalized.loadPaths,
        cache: params.cache,
        env,
      });
  const diagnostics: PluginDiagnostic[] = [...discovery.diagnostics];
  const candidates: PluginCandidate[] = discovery.candidates;
  const records: PluginManifestRecord[] = [];
  const seenIds = new Map<string, SeenIdEntry>();
  const realpathCache = new Map<string, string>();
  const currentHostVersion = resolveRuntimeServiceVersion(env);

  for (const candidate of candidates) {
    const rejectHardlinks = candidate.origin !== "bundled";
    const isBundleRecord = (candidate.format ?? "player-one") === "bundle";
    const manifestRes:
      | ReturnType<typeof loadPluginManifest>
      | ReturnType<typeof loadBundleManifest>
      | { ok: true; manifest: PluginManifest; manifestPath: string } =
      candidate.origin === "bundled" && candidate.bundledManifest && candidate.bundledManifestPath
        ? {
            ok: true,
            manifest: candidate.bundledManifest,
            manifestPath: candidate.bundledManifestPath,
          }
        : isBundleRecord && candidate.bundleFormat
          ? loadBundleManifest({
              rootDir: candidate.rootDir,
              bundleFormat: candidate.bundleFormat,
              rejectHardlinks,
            })
          : loadPluginManifest(candidate.rootDir, rejectHardlinks);
    if (!manifestRes.ok) {
      diagnostics.push({
        level: "error",
        message: manifestRes.error,
        source: manifestRes.manifestPath,
      });
      continue;
    }
    const manifest = manifestRes.manifest;
    const minHostVersionCheck = checkMinHostVersion({
      currentVersion: currentHostVersion,
      minHostVersion: candidate.packageManifest?.install?.minHostVersion,
    });
    if (!minHostVersionCheck.ok) {
      const packageManifestSource = path.join(candidate.packageDir ?? candidate.rootDir, "package.json");
      diagnostics.push({
        level: minHostVersionCheck.kind === "unknown_host_version" ? "warn" : "error",
        pluginId: manifest.id,
        source: packageManifestSource,
        message:
          minHostVersionCheck.kind === "invalid"
            ? `plugin manifest invalid | ${minHostVersionCheck.error}`
            : minHostVersionCheck.kind === "unknown_host_version"
              ? `plugin requires Arc >=${minHostVersionCheck.requirement.minimumLabel}, but this host version could not be determined; skipping load`
              : `plugin requires Arc >=${minHostVersionCheck.requirement.minimumLabel}, but this host is ${minHostVersionCheck.currentVersion}; skipping load`,
      });
      continue;
    }

    if (!isCompatiblePluginIdHint(candidate.idHint, manifest.id)) {
      diagnostics.push({
        level: "warn",
        pluginId: manifest.id,
        source: candidate.source,
        message: `plugin id mismatch (manifest uses "${manifest.id}", entry hints "${candidate.idHint}")`,
      });
    }

    const configSchema = "configSchema" in manifest ? manifest.configSchema : undefined;
    const schemaCacheKey = (() => {
      if (!configSchema) {
        return undefined;
      }
      const manifestMtime = safeStatMtimeMs(manifestRes.manifestPath);
      return manifestMtime ? `${manifestRes.manifestPath}:${manifestMtime}` : manifestRes.manifestPath;
    })();

    const existing = seenIds.get(manifest.id);
    if (existing) {
      // Check whether both candidates point to the same physical directory
      // (e.g. via symlinks or different path representations). If so, this
      // is a false-positive duplicate and can be silently skipped.
      const samePath = existing.candidate.rootDir === candidate.rootDir;
      const samePlugin = (() => {
        if (samePath) {
          return true;
        }
        const existingReal = safeRealpathSync(existing.candidate.rootDir, realpathCache);
        const candidateReal = safeRealpathSync(candidate.rootDir, realpathCache);
        return Boolean(existingReal && candidateReal && existingReal === candidateReal);
      })();
      if (samePlugin) {
        // Prefer higher-precedence origins even if candidates are passed in
        // an unexpected order (config > workspace > global > bundled).
        if (PLUGIN_ORIGIN_RANK[candidate.origin] < PLUGIN_ORIGIN_RANK[existing.candidate.origin]) {
          records[existing.recordIndex] = isBundleRecord
            ? buildBundleRecord({
                manifest: manifest as Parameters<typeof buildBundleRecord>[0]["manifest"],
                candidate,
                manifestPath: manifestRes.manifestPath,
              })
            : buildRecord({
                manifest: manifest as PluginManifest,
                candidate,
                manifestPath: manifestRes.manifestPath,
                schemaCacheKey,
                configSchema,
              });
          seenIds.set(manifest.id, { candidate, recordIndex: existing.recordIndex });
        }
        continue;
      }
      const isOperatorOverridingBundled =
        (existing.candidate.operatorExtension === true && candidate.origin === "bundled") ||
        (candidate.operatorExtension === true && existing.candidate.origin === "bundled");
      if (!isOperatorOverridingBundled) {
        diagnostics.push({
          level: "warn",
          pluginId: manifest.id,
          source: candidate.source,
          message:
            resolveDuplicatePrecedenceRank({
              pluginId: manifest.id,
              candidate,
              config,
              env,
            }) <
            resolveDuplicatePrecedenceRank({
              pluginId: manifest.id,
              candidate: existing.candidate,
              config,
              env,
            })
              ? `duplicate plugin id detected; ${existing.candidate.origin} plugin will be overridden by ${candidate.origin} plugin (${candidate.source})`
              : `duplicate plugin id detected; ${candidate.origin} plugin will be overridden by ${existing.candidate.origin} plugin (${candidate.source})`,
        });
      }
    } else {
      seenIds.set(manifest.id, { candidate, recordIndex: records.length });
    }

    records.push(
      isBundleRecord
        ? buildBundleRecord({
            manifest: manifest as Parameters<typeof buildBundleRecord>[0]["manifest"],
            candidate,
            manifestPath: manifestRes.manifestPath,
          })
        : buildRecord({
            manifest: manifest as PluginManifest,
            candidate,
            manifestPath: manifestRes.manifestPath,
            schemaCacheKey,
            configSchema,
          }),
    );
  }

  const registry = { plugins: records, diagnostics };
  const hasReadError = hasExtensionsDirReadError(diagnostics);
  let expiresAt = 0;
  if (cacheEnabled) {
    const baseTtl = resolveManifestCacheMs(env);
    const ttl = hasReadError ? Math.min(baseTtl, READ_ERROR_MANIFEST_CACHE_MS) : baseTtl;
    if (ttl > 0) {
      expiresAt = Date.now() + ttl;
      registryCache.set(cacheKey, { expiresAt, registry });
    }
  }
  bumpManifestRegistryGeneration(expiresAt);
  return registry;
}

import fs from "node:fs";
import path from "node:path";
import { isOptionalAddonId } from "../canon/optional-addons.js";
import { resolvePluginManifestPathIn } from "../canon/plugin-manifest-filename.js";
import { matchBoundaryFileOpenFailure, openBoundaryFileSync } from "../infra/boundary-file-read.js";
import { resolveUserPath } from "../utils.js";
import { detectBundleManifestFormat, loadBundleManifest } from "./bundle-manifest.js";
import {
  BUNDLED_PLUGIN_METADATA,
  type GeneratedBundledPluginMetadata,
  resolveBundledPluginGeneratedPath,
} from "./bundled-plugin-metadata.js";
import {
  DEFAULT_PLUGIN_ENTRY_CANDIDATES,
  getPackageManifestMetadata,
  type PluginManifest,
  resolvePackageExtensionEntries,
  type PlayerOnePackageManifest,
  type PackageManifest,
} from "./manifest.js";
import { getOperatorExtensions } from "./operator-extensions/state.js";
import { formatPosixMode, isPathInside, safeRealpathSync, safeStatSync } from "./path-safety.js";
import { resolvePluginCacheInputs, resolvePluginSourceRoots } from "./roots.js";
import type { PluginBundleFormat, PluginDiagnostic, PluginFormat, PluginOrigin } from "./types.js";

const EXTENSION_EXTS = new Set([".ts", ".js", ".mts", ".cts", ".mjs", ".cjs"]);

const CANONICAL_PACKAGE_ID_ALIASES: Record<string, string> = {
  "elevenlabs-speech": "elevenlabs",
  "microsoft-speech": "microsoft",
  "ollama-provider": "ollama",
  "sglang-provider": "sglang",
  "vllm-provider": "vllm",
};

export type PluginCandidate = {
  idHint: string;
  source: string;
  setupSource?: string;
  rootDir: string;
  origin: PluginOrigin;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  workspaceDir?: string;
  packageName?: string;
  packageVersion?: string;
  packageDescription?: string;
  packageDir?: string;
  packageManifest?: PlayerOnePackageManifest;
  bundledManifest?: PluginManifest;
  bundledManifestPath?: string;
  /**
   * Set for a package from the install's operator folder (plugins/operator-extensions):
   * it outranks every same-id candidate, is enabled whatever the tenant's plugin
   * settings say, and takes its config from the package, never from `plugins.entries`.
   */
  operatorExtension?: true;
  /** The operator package's own config.json, for an operator-extension candidate. */
  operatorConfig?: Record<string, unknown>;
};

export type PluginDiscoveryResult = {
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
};

const discoveryCache = new Map<string, { expiresAt: number; result: PluginDiscoveryResult }>();

// Freshness is owned by the explicit clears (install/enable/disable flows call
// clearPluginManifestRegistryCache, which cascades here; out-of-process
// installs restart the runtime via the plugins.* restart-class config reload),
// so the TTL only bounds staleness for unsignalled external edits. The old 1s
// TTL made the boot-time skill/watcher train (one call per agent workspace,
// ~600ms apart under starvation) miss on almost every call -- #234.
const DEFAULT_DISCOVERY_CACHE_MS = 60_000;

export function clearPluginDiscoveryCache(): void {
  discoveryCache.clear();
}

function resolveDiscoveryCacheMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PLAYER_ONE_PLUGIN_DISCOVERY_CACHE_MS?.trim();
  if (raw === "" || raw === "0") {
    return 0;
  }
  if (!raw) {
    return DEFAULT_DISCOVERY_CACHE_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_DISCOVERY_CACHE_MS;
  }
  return Math.max(0, parsed);
}

function shouldUseDiscoveryCache(env: NodeJS.ProcessEnv): boolean {
  const disabled = env.PLAYER_ONE_DISABLE_PLUGIN_DISCOVERY_CACHE?.trim();
  if (disabled) {
    return false;
  }
  return resolveDiscoveryCacheMs(env) > 0;
}

function buildDiscoveryCacheKey(params: {
  workspaceDir?: string;
  extraPaths?: string[];
  ownershipUid?: number | null;
  env: NodeJS.ProcessEnv;
}): string {
  const { roots, loadPaths } = resolvePluginCacheInputs({
    workspaceDir: params.workspaceDir,
    loadPaths: params.extraPaths,
    env: params.env,
  });
  const workspaceKey = roots.workspace ?? "";
  const configExtensionsRoot = roots.global ?? "";
  const bundledRoot = roots.stock ?? "";
  const ownershipUid = params.ownershipUid ?? currentUid();
  const containerKey = ownershipUid === 0 && isContainerEnvironment(params.env) ? "container" : "";
  const operatorKey = getOperatorExtensions()
    .packages.filter((pkg) => pkg.hasCode)
    .map((pkg) => `${pkg.id}@${pkg.root}`)
    .join(",");
  return `${workspaceKey}::${ownershipUid ?? "none"}::${containerKey}::${configExtensionsRoot}::${bundledRoot}::${operatorKey}::${JSON.stringify(loadPaths)}`;
}

function currentUid(overrideUid?: number | null): number | null {
  if (overrideUid !== undefined) {
    return overrideUid;
  }
  if (process.platform === "win32") {
    return null;
  }
  if (typeof process.getuid !== "function") {
    return null;
  }
  return process.getuid();
}

export type CandidateBlockReason =
  | "source_escapes_root"
  | "path_stat_failed"
  | "path_world_writable"
  | "path_suspicious_ownership";

type CandidateBlockIssue = {
  reason: CandidateBlockReason;
  sourcePath: string;
  rootPath: string;
  targetPath: string;
  sourceRealPath?: string;
  rootRealPath?: string;
  modeBits?: number;
  foundUid?: number;
  expectedUid?: number;
};

function checkSourceEscapesRoot(params: { source: string; rootDir: string }): CandidateBlockIssue | null {
  const sourceRealPath = safeRealpathSync(params.source);
  const rootRealPath = safeRealpathSync(params.rootDir);
  if (!sourceRealPath || !rootRealPath) {
    return null;
  }
  if (isPathInside(rootRealPath, sourceRealPath)) {
    return null;
  }
  return {
    reason: "source_escapes_root",
    sourcePath: params.source,
    rootPath: params.rootDir,
    targetPath: params.source,
    sourceRealPath,
    rootRealPath,
  };
}

function checkPathStatAndPermissions(params: {
  source: string;
  rootDir: string;
  origin: PluginOrigin;
  uid: number | null;
}): CandidateBlockIssue | null {
  if (process.platform === "win32") {
    return null;
  }
  const pathsToCheck = [params.rootDir, params.source];
  const seen = new Set<string>();
  for (const targetPath of pathsToCheck) {
    const normalized = path.resolve(targetPath);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    let stat = safeStatSync(targetPath);
    if (!stat) {
      return {
        reason: "path_stat_failed",
        sourcePath: params.source,
        rootPath: params.rootDir,
        targetPath,
      };
    }
    let modeBits = stat.mode & 0o777;
    if ((modeBits & 0o002) !== 0 && params.origin === "bundled") {
      // npm/global installs can create package-managed extension dirs without
      // directory entries in the tarball, which may widen them to 0777.
      // Tighten bundled dirs in place before applying the normal safety gate.
      try {
        fs.chmodSync(targetPath, modeBits & ~0o022);
        const repairedStat = safeStatSync(targetPath);
        if (!repairedStat) {
          return {
            reason: "path_stat_failed",
            sourcePath: params.source,
            rootPath: params.rootDir,
            targetPath,
          };
        }
        stat = repairedStat;
        modeBits = repairedStat.mode & 0o777;
      } catch {
        // Fall through to the normal block path below when repair is not possible.
      }
    }
    if ((modeBits & 0o002) !== 0) {
      return {
        reason: "path_world_writable",
        sourcePath: params.source,
        rootPath: params.rootDir,
        targetPath,
        modeBits,
      };
    }
    if (
      params.origin !== "bundled" &&
      params.uid !== null &&
      typeof stat.uid === "number" &&
      stat.uid !== params.uid &&
      stat.uid !== 0
    ) {
      return {
        reason: "path_suspicious_ownership",
        sourcePath: params.source,
        rootPath: params.rootDir,
        targetPath,
        foundUid: stat.uid,
        expectedUid: params.uid,
      };
    }
  }
  return null;
}

function findCandidateBlockIssue(params: {
  source: string;
  rootDir: string;
  origin: PluginOrigin;
  ownershipUid?: number | null;
}): CandidateBlockIssue | null {
  const escaped = checkSourceEscapesRoot({
    source: params.source,
    rootDir: params.rootDir,
  });
  if (escaped) {
    return escaped;
  }
  return checkPathStatAndPermissions({
    source: params.source,
    rootDir: params.rootDir,
    origin: params.origin,
    uid: currentUid(params.ownershipUid),
  });
}

function formatCandidateBlockMessage(issue: CandidateBlockIssue): string {
  if (issue.reason === "source_escapes_root") {
    return `blocked plugin candidate: source escapes plugin root (${issue.sourcePath} -> ${issue.sourceRealPath}; root=${issue.rootRealPath})`;
  }
  if (issue.reason === "path_stat_failed") {
    return `blocked plugin candidate: cannot stat path (${issue.targetPath})`;
  }
  if (issue.reason === "path_world_writable") {
    return `blocked plugin candidate: world-writable path (${issue.targetPath}, mode=${formatPosixMode(issue.modeBits ?? 0)})`;
  }
  return `blocked plugin candidate: suspicious ownership (${issue.targetPath}, uid=${issue.foundUid}, expected uid=${issue.expectedUid} or root)`;
}

const rootOwnershipDiagnostics = new WeakMap<PluginDiagnostic, CandidateBlockIssue>();

function isContainerEnvironment(env: NodeJS.ProcessEnv): boolean {
  return (
    env.PLAYER_ONE_DEPLOY === "compose" ||
    Boolean(env.KUBERNETES_SERVICE_HOST?.trim()) ||
    fs.existsSync("/.dockerenv") ||
    fs.existsSync("/run/.containerenv")
  );
}

// Running a CLI command as root inside the container trips the ownership check
// on node-owned paths (including image-pinned load paths such as WhatsApp,
// which still loads via the bundled root). Keep the ownership check unchanged,
// collapse root-caused warnings into one -u node hint, and name any plugin path
// that did not load another way.
function collapseContainerRootOwnershipDiagnostics(
  diagnostics: PluginDiagnostic[],
  candidates: PluginCandidate[],
  env: NodeJS.ProcessEnv,
): PluginDiagnostic[] {
  if (!diagnostics.some((diag) => rootOwnershipDiagnostics.has(diag)) || !isContainerEnvironment(env)) {
    return diagnostics;
  }
  const realPath = (target: string) => safeRealpathSync(target) ?? path.resolve(target);
  const loadedSources = new Set(candidates.map((candidate) => realPath(candidate.source)));
  const skippedByRealPath = new Map<string, string>();
  for (const diag of diagnostics) {
    const issue = rootOwnershipDiagnostics.get(diag);
    if (!issue) {
      continue;
    }
    const realSource = realPath(issue.sourcePath);
    if (!loadedSources.has(realSource) && !skippedByRealPath.has(realSource)) {
      skippedByRealPath.set(realSource, issue.sourcePath);
    }
  }
  const skipped = [...skippedByRealPath.values()];
  const message =
    skipped.length > 0
      ? `running as root inside the container; skipped plugins not owned by root: ${skipped.join(", ")}. Run container commands as node (e.g. -u node).`
      : "running as root inside the container; run container commands as node (e.g. -u node) so plugin ownership matches";
  return [{ level: "warn", message }, ...diagnostics.filter((diag) => !rootOwnershipDiagnostics.has(diag))];
}

function isUnsafePluginCandidate(params: {
  source: string;
  rootDir: string;
  origin: PluginOrigin;
  diagnostics: PluginDiagnostic[];
  ownershipUid?: number | null;
}): boolean {
  const issue = findCandidateBlockIssue({
    source: params.source,
    rootDir: params.rootDir,
    origin: params.origin,
    ownershipUid: params.ownershipUid,
  });
  if (!issue) {
    return false;
  }
  const diag: PluginDiagnostic = {
    level: "warn",
    source: issue.targetPath,
    message: formatCandidateBlockMessage(issue),
  };
  if (issue.reason === "path_suspicious_ownership" && issue.expectedUid === 0) {
    rootOwnershipDiagnostics.set(diag, issue);
  }
  params.diagnostics.push(diag);
  return true;
}

function isExtensionFile(filePath: string): boolean {
  const ext = path.extname(filePath);
  if (!EXTENSION_EXTS.has(ext)) {
    return false;
  }
  return !filePath.endsWith(".d.ts");
}

function shouldIgnoreScannedDirectory(dirName: string): boolean {
  const normalized = dirName.trim().toLowerCase();
  if (!normalized) {
    return true;
  }
  if (normalized.endsWith(".bak")) {
    return true;
  }
  if (normalized.includes(".backup-")) {
    return true;
  }
  if (normalized.includes(".disabled")) {
    return true;
  }
  return false;
}

function readPackageManifest(dir: string, rejectHardlinks = true): PackageManifest | null {
  const manifestPath = path.join(dir, "package.json");
  const opened = openBoundaryFileSync({
    absolutePath: manifestPath,
    rootPath: dir,
    boundaryLabel: "plugin package directory",
    rejectHardlinks,
  });
  if (!opened.ok) {
    return null;
  }
  try {
    const raw = fs.readFileSync(opened.fd, "utf-8");
    return JSON.parse(raw) as PackageManifest;
  } catch {
    return null;
  } finally {
    fs.closeSync(opened.fd);
  }
}

function deriveIdHint(params: { filePath: string; packageName?: string; hasMultipleExtensions: boolean }): string {
  const base = path.basename(params.filePath, path.extname(params.filePath));
  const rawPackageName = params.packageName?.trim();
  if (!rawPackageName) {
    return base;
  }

  // Prefer the unscoped name so config keys stay stable even when the npm
  // package is scoped (example: @1p-dev/voice-call -> voice-call).
  const unscoped = rawPackageName.includes("/") ? (rawPackageName.split("/").pop() ?? rawPackageName) : rawPackageName;
  const canonicalPackageId = CANONICAL_PACKAGE_ID_ALIASES[unscoped] ?? unscoped;
  const normalizedPackageId =
    canonicalPackageId.endsWith("-provider") && canonicalPackageId.length > "-provider".length
      ? canonicalPackageId.slice(0, -"-provider".length)
      : canonicalPackageId;

  if (!params.hasMultipleExtensions) {
    return normalizedPackageId;
  }
  return `${normalizedPackageId}/${base}`;
}

function addCandidate(params: {
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
  seen: Set<string>;
  idHint: string;
  source: string;
  setupSource?: string;
  rootDir: string;
  origin: PluginOrigin;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  ownershipUid?: number | null;
  workspaceDir?: string;
  manifest?: PackageManifest | null;
  packageDir?: string;
  bundledManifest?: PluginManifest;
  bundledManifestPath?: string;
}) {
  const resolved = path.resolve(params.source);
  if (params.seen.has(resolved)) {
    return;
  }
  const resolvedRoot = safeRealpathSync(params.rootDir) ?? path.resolve(params.rootDir);
  if (
    isUnsafePluginCandidate({
      source: resolved,
      rootDir: resolvedRoot,
      origin: params.origin,
      diagnostics: params.diagnostics,
      ownershipUid: params.ownershipUid,
    })
  ) {
    return;
  }
  params.seen.add(resolved);
  const manifest = params.manifest ?? null;
  params.candidates.push({
    idHint: params.idHint,
    source: resolved,
    setupSource: params.setupSource,
    rootDir: resolvedRoot,
    origin: params.origin,
    format: params.format ?? "player-one",
    bundleFormat: params.bundleFormat,
    workspaceDir: params.workspaceDir,
    packageName: manifest?.name?.trim() || undefined,
    packageVersion: manifest?.version?.trim() || undefined,
    packageDescription: manifest?.description?.trim() || undefined,
    packageDir: params.packageDir,
    packageManifest: getPackageManifestMetadata(manifest ?? undefined),
    bundledManifest: params.bundledManifest,
    bundledManifestPath: params.bundledManifestPath,
  });
}

function discoverBundleInRoot(params: {
  rootDir: string;
  origin: PluginOrigin;
  ownershipUid?: number | null;
  workspaceDir?: string;
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
  seen: Set<string>;
}): "added" | "invalid" | "none" {
  const bundleFormat = detectBundleManifestFormat(params.rootDir);
  if (!bundleFormat) {
    return "none";
  }
  const bundleManifest = loadBundleManifest({
    rootDir: params.rootDir,
    bundleFormat,
    rejectHardlinks: params.origin !== "bundled",
  });
  if (!bundleManifest.ok) {
    params.diagnostics.push({
      level: "error",
      message: bundleManifest.error,
      source: bundleManifest.manifestPath,
    });
    return "invalid";
  }
  addCandidate({
    candidates: params.candidates,
    diagnostics: params.diagnostics,
    seen: params.seen,
    idHint: bundleManifest.manifest.id,
    source: params.rootDir,
    rootDir: params.rootDir,
    origin: params.origin,
    format: "bundle",
    bundleFormat,
    ownershipUid: params.ownershipUid,
    workspaceDir: params.workspaceDir,
  });
  return "added";
}

function resolvePackageEntrySource(params: {
  packageDir: string;
  entryPath: string;
  sourceLabel: string;
  diagnostics: PluginDiagnostic[];
  rejectHardlinks?: boolean;
}): string | null {
  const source = path.resolve(params.packageDir, params.entryPath);
  const opened = openBoundaryFileSync({
    absolutePath: source,
    rootPath: params.packageDir,
    boundaryLabel: "plugin package directory",
    rejectHardlinks: params.rejectHardlinks ?? true,
  });
  if (!opened.ok) {
    return matchBoundaryFileOpenFailure(opened, {
      path: () => null,
      io: () => {
        params.diagnostics.push({
          level: "warn",
          message: `extension entry unreadable (I/O error): ${params.entryPath}`,
          source: params.sourceLabel,
        });
        return null;
      },
      fallback: () => {
        params.diagnostics.push({
          level: "error",
          message: `extension entry escapes package directory: ${params.entryPath}`,
          source: params.sourceLabel,
        });
        return null;
      },
    });
  }
  const safeSource = opened.path;
  fs.closeSync(opened.fd);
  return safeSource;
}

function discoverInDirectory(params: {
  dir: string;
  origin: PluginOrigin;
  ownershipUid?: number | null;
  workspaceDir?: string;
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
  seen: Set<string>;
  skipDirectories?: Set<string>;
}) {
  if (!fs.existsSync(params.dir)) {
    return;
  }
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(params.dir, { withFileTypes: true });
  } catch (err) {
    params.diagnostics.push({
      level: "warn",
      message: `failed to read extensions dir: ${params.dir} (${String(err)})`,
      source: params.dir,
    });
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(params.dir, entry.name);
    if (entry.isFile()) {
      if (!isExtensionFile(fullPath)) {
        continue;
      }
      addCandidate({
        candidates: params.candidates,
        diagnostics: params.diagnostics,
        seen: params.seen,
        idHint: path.basename(entry.name, path.extname(entry.name)),
        source: fullPath,
        rootDir: path.dirname(fullPath),
        origin: params.origin,
        ownershipUid: params.ownershipUid,
        workspaceDir: params.workspaceDir,
      });
    }
    if (!entry.isDirectory()) {
      continue;
    }
    if (params.skipDirectories?.has(entry.name)) {
      continue;
    }
    if (shouldIgnoreScannedDirectory(entry.name)) {
      continue;
    }

    const rejectHardlinks = params.origin !== "bundled";
    const manifest = readPackageManifest(fullPath, rejectHardlinks);
    const extensionResolution = resolvePackageExtensionEntries(manifest ?? undefined);
    const extensions = extensionResolution.status === "ok" ? extensionResolution.entries : [];
    const setupEntryPath = getPackageManifestMetadata(manifest ?? undefined)?.setupEntry;
    const setupSource =
      typeof setupEntryPath === "string" && setupEntryPath.trim().length > 0
        ? resolvePackageEntrySource({
            packageDir: fullPath,
            entryPath: setupEntryPath,
            sourceLabel: fullPath,
            diagnostics: params.diagnostics,
            rejectHardlinks,
          })
        : null;

    if (extensions.length > 0) {
      for (const extPath of extensions) {
        const resolved = resolvePackageEntrySource({
          packageDir: fullPath,
          entryPath: extPath,
          sourceLabel: fullPath,
          diagnostics: params.diagnostics,
          rejectHardlinks,
        });
        if (!resolved) {
          continue;
        }
        addCandidate({
          candidates: params.candidates,
          diagnostics: params.diagnostics,
          seen: params.seen,
          idHint: deriveIdHint({
            filePath: resolved,
            packageName: manifest?.name,
            hasMultipleExtensions: extensions.length > 1,
          }),
          source: resolved,
          ...(setupSource ? { setupSource } : {}),
          rootDir: fullPath,
          origin: params.origin,
          ownershipUid: params.ownershipUid,
          workspaceDir: params.workspaceDir,
          manifest,
          packageDir: fullPath,
        });
      }
      continue;
    }

    const bundleDiscovery = discoverBundleInRoot({
      rootDir: fullPath,
      origin: params.origin,
      ownershipUid: params.ownershipUid,
      workspaceDir: params.workspaceDir,
      candidates: params.candidates,
      diagnostics: params.diagnostics,
      seen: params.seen,
    });
    if (bundleDiscovery === "added") {
      continue;
    }

    const indexFile = [...DEFAULT_PLUGIN_ENTRY_CANDIDATES]
      .map((candidate) => path.join(fullPath, candidate))
      .find((candidate) => fs.existsSync(candidate));
    if (indexFile && isExtensionFile(indexFile)) {
      addCandidate({
        candidates: params.candidates,
        diagnostics: params.diagnostics,
        seen: params.seen,
        idHint: entry.name,
        source: indexFile,
        ...(setupSource ? { setupSource } : {}),
        rootDir: fullPath,
        origin: params.origin,
        ownershipUid: params.ownershipUid,
        workspaceDir: params.workspaceDir,
        manifest,
        packageDir: fullPath,
      });
    }
  }
}

function discoverFromPath(params: {
  rawPath: string;
  origin: PluginOrigin;
  ownershipUid?: number | null;
  workspaceDir?: string;
  env: NodeJS.ProcessEnv;
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
  seen: Set<string>;
}) {
  const resolved = resolveUserPath(params.rawPath, params.env);
  if (!fs.existsSync(resolved)) {
    params.diagnostics.push({
      level: "error",
      message: `plugin path not found: ${resolved}`,
      source: resolved,
    });
    return;
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (!isExtensionFile(resolved)) {
      params.diagnostics.push({
        level: "error",
        message: `plugin path is not a supported file: ${resolved}`,
        source: resolved,
      });
      return;
    }
    addCandidate({
      candidates: params.candidates,
      diagnostics: params.diagnostics,
      seen: params.seen,
      idHint: path.basename(resolved, path.extname(resolved)),
      source: resolved,
      rootDir: path.dirname(resolved),
      origin: params.origin,
      ownershipUid: params.ownershipUid,
      workspaceDir: params.workspaceDir,
    });
    return;
  }

  if (stat.isDirectory()) {
    const rejectHardlinks = params.origin !== "bundled";
    const manifest = readPackageManifest(resolved, rejectHardlinks);
    const extensionResolution = resolvePackageExtensionEntries(manifest ?? undefined);
    const extensions = extensionResolution.status === "ok" ? extensionResolution.entries : [];
    const setupEntryPath = getPackageManifestMetadata(manifest ?? undefined)?.setupEntry;
    const setupSource =
      typeof setupEntryPath === "string" && setupEntryPath.trim().length > 0
        ? resolvePackageEntrySource({
            packageDir: resolved,
            entryPath: setupEntryPath,
            sourceLabel: resolved,
            diagnostics: params.diagnostics,
            rejectHardlinks,
          })
        : null;

    if (extensions.length > 0) {
      for (const extPath of extensions) {
        const source = resolvePackageEntrySource({
          packageDir: resolved,
          entryPath: extPath,
          sourceLabel: resolved,
          diagnostics: params.diagnostics,
          rejectHardlinks,
        });
        if (!source) {
          continue;
        }
        addCandidate({
          candidates: params.candidates,
          diagnostics: params.diagnostics,
          seen: params.seen,
          idHint: deriveIdHint({
            filePath: source,
            packageName: manifest?.name,
            hasMultipleExtensions: extensions.length > 1,
          }),
          source,
          ...(setupSource ? { setupSource } : {}),
          rootDir: resolved,
          origin: params.origin,
          ownershipUid: params.ownershipUid,
          workspaceDir: params.workspaceDir,
          manifest,
          packageDir: resolved,
        });
      }
      return;
    }

    const bundleDiscovery = discoverBundleInRoot({
      rootDir: resolved,
      origin: params.origin,
      ownershipUid: params.ownershipUid,
      workspaceDir: params.workspaceDir,
      candidates: params.candidates,
      diagnostics: params.diagnostics,
      seen: params.seen,
    });
    if (bundleDiscovery === "added") {
      return;
    }

    const indexFile = [...DEFAULT_PLUGIN_ENTRY_CANDIDATES]
      .map((candidate) => path.join(resolved, candidate))
      .find((candidate) => fs.existsSync(candidate));

    if (indexFile && isExtensionFile(indexFile)) {
      addCandidate({
        candidates: params.candidates,
        diagnostics: params.diagnostics,
        seen: params.seen,
        idHint: path.basename(resolved),
        source: indexFile,
        ...(setupSource ? { setupSource } : {}),
        rootDir: resolved,
        origin: params.origin,
        ownershipUid: params.ownershipUid,
        workspaceDir: params.workspaceDir,
        manifest,
        packageDir: resolved,
      });
      return;
    }

    discoverInDirectory({
      dir: resolved,
      origin: params.origin,
      ownershipUid: params.ownershipUid,
      workspaceDir: params.workspaceDir,
      candidates: params.candidates,
      diagnostics: params.diagnostics,
      seen: params.seen,
    });
    return;
  }
}

function discoverBundledMetadataInDirectory(params: {
  dir: string;
  ownershipUid?: number | null;
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
  seen: Set<string>;
}) {
  if (!fs.existsSync(params.dir)) {
    return null;
  }

  const coveredDirectories = new Set<string>();
  const presentEntries: GeneratedBundledPluginMetadata[] = [];
  const missingEntries: GeneratedBundledPluginMetadata[] = [];
  for (const entry of BUNDLED_PLUGIN_METADATA) {
    if (fs.existsSync(path.join(params.dir, entry.dirName))) {
      presentEntries.push(entry);
    } else if (!isOptionalAddonId(entry.manifest.id) && !isOptionalAddonId(entry.dirName)) {
      missingEntries.push(entry);
    }
  }

  // A bundled plugin root that holds SOME of the known bundled plugins but not
  // all of them is stale or incomplete (a dev checkout's dist-runtime/ staged
  // before the newest extensions existed, a half-copied image layer). Reporting
  // the absent ones by name is the only thing that separates that from a
  // healthy root: the answer is otherwise a smaller plugin count with no
  // diagnostics at all. Optional add-ons (`OPTIONAL_ADDON_IDS`) are expected to
  // be absent on a public install and do not warn. A root holding NONE of them
  // is not a metadata-shaped bundled root (a test fixture, an operator override)
  // and says nothing.
  if (presentEntries.length > 0) {
    for (const entry of missingEntries) {
      params.diagnostics.push({
        level: "warn",
        pluginId: entry.manifest.id,
        source: path.join(params.dir, entry.dirName),
        message: `bundled plugin directory missing from bundled plugin root: ${path.join(params.dir, entry.dirName)} (root holds ${presentEntries.length} of ${BUNDLED_PLUGIN_METADATA.length} known bundled plugins; rebuild or remove the stale root)`,
      });
    }
  }

  for (const entry of presentEntries) {
    const rootDir = path.join(params.dir, entry.dirName);
    coveredDirectories.add(entry.dirName);
    const source = resolveBundledPluginGeneratedPath(rootDir, entry.source);
    if (!source) {
      params.diagnostics.push({
        level: "warn",
        pluginId: entry.manifest.id,
        source: rootDir,
        message: `bundled plugin entry not found: ${rootDir} (looked for "${entry.source.built}" and "${entry.source.source}"); the directory is present but cannot be loaded`,
      });
      continue;
    }
    const setupSource = resolveBundledPluginGeneratedPath(rootDir, entry.setupSource);
    const packageManifest = readPackageManifest(rootDir, false);
    addCandidate({
      candidates: params.candidates,
      diagnostics: params.diagnostics,
      seen: params.seen,
      idHint: entry.idHint,
      source,
      ...(setupSource ? { setupSource } : {}),
      rootDir,
      origin: "bundled",
      ownershipUid: params.ownershipUid,
      manifest: {
        ...packageManifest,
        ...(!packageManifest?.name && entry.packageName ? { name: entry.packageName } : {}),
        ...(!packageManifest?.version && entry.packageVersion ? { version: entry.packageVersion } : {}),
        ...(!packageManifest?.description && entry.packageDescription ? { description: entry.packageDescription } : {}),
        ...(!packageManifest?.["player-one"] && entry.packageManifest ? { "player-one": entry.packageManifest } : {}),
      },
      packageDir: rootDir,
      bundledManifest: entry.manifest,
      bundledManifestPath: resolvePluginManifestPathIn(rootDir),
    });
  }

  return coveredDirectories;
}

export function discoverPlayerOnePlugins(params: {
  workspaceDir?: string;
  extraPaths?: string[];
  ownershipUid?: number | null;
  cache?: boolean;
  env?: NodeJS.ProcessEnv;
}): PluginDiscoveryResult {
  const env = params.env ?? process.env;
  const cacheEnabled = params.cache !== false && shouldUseDiscoveryCache(env);
  const cacheKey = buildDiscoveryCacheKey({
    workspaceDir: params.workspaceDir,
    extraPaths: params.extraPaths,
    ownershipUid: params.ownershipUid,
    env,
  });
  if (cacheEnabled) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
  }

  const candidates: PluginCandidate[] = [];
  const diagnostics: PluginDiagnostic[] = [];
  const seen = new Set<string>();
  const workspaceDir = params.workspaceDir?.trim();
  const workspaceRoot = workspaceDir ? resolveUserPath(workspaceDir, env) : undefined;
  const roots = resolvePluginSourceRoots({ workspaceDir: workspaceRoot, env });
  // Candidates carry a workspace stamp only when the workspace actually
  // contributes a plugin root. Otherwise the result is workspace-independent
  // and is SHARED across workspaces via the collapsed cache key (see
  // resolvePluginCacheInputs) -- a caller-specific stamp would leak the first
  // caller's workspace into every later caller's cached candidates.
  const workspaceContributes = Boolean(roots.workspace && fs.existsSync(roots.workspace));
  const stampWorkspaceDir = workspaceContributes ? workspaceDir || undefined : undefined;

  // The install's operator extensions that carry code come first, so that any
  // same-id copy found below (a load path, an install, a workspace copy) loses.
  // Their folders passed the operator trust rule already (root-owned throughout).
  for (const pkg of getOperatorExtensions().packages) {
    if (!pkg.hasCode) {
      continue;
    }
    const before = candidates.length;
    discoverFromPath({
      rawPath: pkg.root,
      origin: "config",
      ownershipUid: params.ownershipUid,
      env,
      candidates,
      diagnostics,
      seen,
    });
    for (const candidate of candidates.slice(before)) {
      candidate.operatorExtension = true;
      candidate.operatorConfig = pkg.config ?? undefined;
    }
  }

  const extra = params.extraPaths ?? [];
  for (const extraPath of extra) {
    if (typeof extraPath !== "string") {
      continue;
    }
    const trimmed = extraPath.trim();
    if (!trimmed) {
      continue;
    }
    discoverFromPath({
      rawPath: trimmed,
      origin: "config",
      ownershipUid: params.ownershipUid,
      workspaceDir: stampWorkspaceDir,
      env,
      candidates,
      diagnostics,
      seen,
    });
  }
  if (workspaceContributes && roots.workspace && workspaceRoot) {
    discoverInDirectory({
      dir: roots.workspace,
      origin: "workspace",
      ownershipUid: params.ownershipUid,
      workspaceDir: workspaceRoot,
      candidates,
      diagnostics,
      seen,
    });
  }

  if (roots.stock) {
    const coveredBundledDirectories = discoverBundledMetadataInDirectory({
      dir: roots.stock,
      ownershipUid: params.ownershipUid,
      candidates,
      diagnostics,
      seen,
    });
    discoverInDirectory({
      dir: roots.stock,
      origin: "bundled",
      ownershipUid: params.ownershipUid,
      candidates,
      diagnostics,
      seen,
      ...(coveredBundledDirectories ? { skipDirectories: coveredBundledDirectories } : {}),
    });
  }

  // Keep auto-discovered global extensions behind bundled plugins.
  // Users can still intentionally override via plugins.load.paths (origin=config).
  discoverInDirectory({
    dir: roots.global,
    origin: "global",
    ownershipUid: params.ownershipUid,
    candidates,
    diagnostics,
    seen,
  });

  const result = { candidates, diagnostics: collapseContainerRootOwnershipDiagnostics(diagnostics, candidates, env) };
  const hasReadError = diagnostics.some((diag) => diag.message.startsWith("failed to read extensions dir:"));
  if (cacheEnabled) {
    const baseTtl = resolveDiscoveryCacheMs(env);
    const ttl = hasReadError ? Math.min(baseTtl, 3_000) : baseTtl;
    if (ttl > 0) {
      discoveryCache.set(cacheKey, { expiresAt: Date.now() + ttl, result });
    }
  }
  return result;
}

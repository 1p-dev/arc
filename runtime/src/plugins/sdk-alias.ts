import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_COMMAND_NAME, PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";
import { resolvePlayerOnePackageRootSync } from "../infra/player-one-root.js";

type PluginSdkAliasCandidateKind = "dist" | "src";

export type LoaderModuleResolveParams = {
  modulePath?: string;
  argv1?: string;
  cwd?: string;
  moduleUrl?: string;
};

type PluginSdkPackageJson = {
  exports?: Record<string, unknown>;
  bin?: string | Record<string, unknown>;
};

function resolveLoaderModulePath(params: LoaderModuleResolveParams = {}): string {
  return params.modulePath ?? fileURLToPath(params.moduleUrl ?? import.meta.url);
}

function readPluginSdkPackageJson(packageRoot: string): PluginSdkPackageJson | null {
  try {
    const pkgRaw = fs.readFileSync(path.join(packageRoot, "package.json"), "utf-8");
    return JSON.parse(pkgRaw) as PluginSdkPackageJson;
  } catch {
    return null;
  }
}

function listPluginSdkSubpathsFromPackageJson(pkg: PluginSdkPackageJson): string[] {
  return Object.keys(pkg.exports ?? {})
    .filter((key) => key.startsWith("./plugin-sdk/"))
    .map((key) => key.slice("./plugin-sdk/".length))
    .filter((subpath) => Boolean(subpath) && !subpath.includes("/"))
    .toSorted();
}

function hasTrustedPlayerOneRootIndicator(params: { packageRoot: string; packageJson: PluginSdkPackageJson }): boolean {
  const packageExports = params.packageJson.exports ?? {};
  const hasPluginSdkRootExport = Object.prototype.hasOwnProperty.call(packageExports, "./plugin-sdk");
  if (!hasPluginSdkRootExport) {
    return false;
  }
  const hasCliEntryExport = Object.prototype.hasOwnProperty.call(packageExports, "./cli-entry");
  const bin = params.packageJson.bin;
  const hasPlayerOneBin =
    (typeof bin === "string" && bin.toLowerCase().includes(PLAYER_ONE_CLI_LAUNCHER)) ||
    (typeof bin === "object" && bin !== null && typeof bin[CLI_COMMAND_NAME] === "string");
  const hasPlayerOneEntrypoint = fs.existsSync(path.join(params.packageRoot, PLAYER_ONE_CLI_LAUNCHER));
  return hasCliEntryExport || hasPlayerOneBin || hasPlayerOneEntrypoint;
}

function readPluginSdkSubpathsFromPackageRoot(packageRoot: string): string[] | null {
  const pkg = readPluginSdkPackageJson(packageRoot);
  if (!pkg) {
    return null;
  }
  if (!hasTrustedPlayerOneRootIndicator({ packageRoot, packageJson: pkg })) {
    return null;
  }
  const subpaths = listPluginSdkSubpathsFromPackageJson(pkg);
  return subpaths.length > 0 ? subpaths : null;
}

function findNearestPluginSdkPackageRoot(startDir: string, maxDepth = 12): string | null {
  let cursor = path.resolve(startDir);
  for (let i = 0; i < maxDepth; i += 1) {
    const subpaths = readPluginSdkSubpathsFromPackageRoot(cursor);
    if (subpaths) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return null;
}

export function resolveLoaderPackageRoot(params: LoaderModuleResolveParams & { modulePath: string }): string | null {
  const cwd = params.cwd ?? path.dirname(params.modulePath);
  const fromModulePath = resolvePlayerOnePackageRootSync({ cwd });
  if (fromModulePath) {
    return fromModulePath;
  }
  const argv1 = params.argv1 ?? process.argv[1];
  const moduleUrl = params.moduleUrl ?? (params.modulePath ? undefined : import.meta.url);
  return resolvePlayerOnePackageRootSync({
    cwd,
    ...(argv1 ? { argv1 } : {}),
    ...(moduleUrl ? { moduleUrl } : {}),
  });
}

function resolveLoaderPluginSdkPackageRoot(params: LoaderModuleResolveParams & { modulePath: string }): string | null {
  const cwd = params.cwd ?? path.dirname(params.modulePath);
  const fromCwd = resolvePlayerOnePackageRootSync({ cwd });
  const fromExplicitHints =
    params.argv1 || params.moduleUrl
      ? resolvePlayerOnePackageRootSync({
          cwd,
          ...(params.argv1 ? { argv1: params.argv1 } : {}),
          ...(params.moduleUrl ? { moduleUrl: params.moduleUrl } : {}),
        })
      : null;
  return (
    fromCwd ??
    fromExplicitHints ??
    findNearestPluginSdkPackageRoot(path.dirname(params.modulePath)) ??
    (params.cwd ? findNearestPluginSdkPackageRoot(params.cwd) : null) ??
    findNearestPluginSdkPackageRoot(process.cwd())
  );
}

export function resolvePluginSdkAliasCandidateOrder(params: {
  modulePath: string;
  isProduction: boolean;
}): PluginSdkAliasCandidateKind[] {
  const normalizedModulePath = params.modulePath.replace(/\\/g, "/");
  const isDistRuntime = normalizedModulePath.includes("/dist/");
  return isDistRuntime || params.isProduction ? ["dist", "src"] : ["src", "dist"];
}

export function listPluginSdkAliasCandidates(params: {
  srcFile: string;
  distFile: string;
  modulePath: string;
  argv1?: string;
  cwd?: string;
  moduleUrl?: string;
}) {
  const orderedKinds = resolvePluginSdkAliasCandidateOrder({
    modulePath: params.modulePath,
    isProduction: process.env.NODE_ENV === "production",
  });
  const packageRoot = resolveLoaderPluginSdkPackageRoot(params);
  if (packageRoot) {
    const candidateMap = {
      src: path.join(packageRoot, "src", "plugin-sdk", params.srcFile),
      dist: path.join(packageRoot, "dist", "plugin-sdk", params.distFile),
    } as const;
    return orderedKinds.map((kind) => candidateMap[kind]);
  }
  let cursor = path.dirname(params.modulePath);
  const candidates: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const candidateMap = {
      src: path.join(cursor, "src", "plugin-sdk", params.srcFile),
      dist: path.join(cursor, "dist", "plugin-sdk", params.distFile),
    } as const;
    for (const kind of orderedKinds) {
      candidates.push(candidateMap[kind]);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return candidates;
}

export function resolvePluginSdkAliasFile(params: {
  srcFile: string;
  distFile: string;
  modulePath?: string;
  argv1?: string;
  cwd?: string;
  moduleUrl?: string;
}): string | null {
  try {
    const modulePath = resolveLoaderModulePath(params);
    for (const candidate of listPluginSdkAliasCandidates({
      srcFile: params.srcFile,
      distFile: params.distFile,
      modulePath,
      argv1: params.argv1,
      cwd: params.cwd,
      moduleUrl: params.moduleUrl,
    })) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * `<package>/<suffix>` pointing at `target`. The alias map is how a jiti-loaded
 * plugin reaches the SDK.
 */
export function aliasEntriesForGatewayPackage(suffix: string, target: string): Record<string, string> {
  return { [`${PLAYER_ONE_PACKAGE_NAME}/${suffix}`]: target };
}

const cachedPluginSdkExportedSubpaths = new Map<string, string[]>();
const cachedPluginSdkScopedAliasMaps = new Map<string, Record<string, string>>();

export function listPluginSdkExportedSubpaths(params: { modulePath?: string } = {}): string[] {
  const modulePath = params.modulePath ?? fileURLToPath(import.meta.url);
  const packageRoot = resolveLoaderPluginSdkPackageRoot({ modulePath });
  if (!packageRoot) {
    return [];
  }
  const cached = cachedPluginSdkExportedSubpaths.get(packageRoot);
  if (cached) {
    return cached;
  }
  const subpaths = readPluginSdkSubpathsFromPackageRoot(packageRoot) ?? [];
  cachedPluginSdkExportedSubpaths.set(packageRoot, subpaths);
  return subpaths;
}

/**
 * Plugin-SDK subpaths omitted from ordinary plugin Jiti aliases as defence in
 * depth (intended for trusted operator extensions; in-process plugins already
 * share the process, so this is hygiene rather than a security boundary).
 */
export const OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS: ReadonlySet<string> = new Set(["host-apps", "person-activity"]);

export function resolvePluginSdkScopedAliasMap(
  params: { modulePath?: string; includeOperatorOnly?: boolean } = {},
): Record<string, string> {
  const modulePath = params.modulePath ?? fileURLToPath(import.meta.url);
  const packageRoot = resolveLoaderPluginSdkPackageRoot({ modulePath });
  if (!packageRoot) {
    return {};
  }
  const includeOperatorOnly = params.includeOperatorOnly === true;
  const orderedKinds = resolvePluginSdkAliasCandidateOrder({
    modulePath,
    isProduction: process.env.NODE_ENV === "production",
  });
  const cacheKey = `${packageRoot}::${orderedKinds.join(",")}::op=${includeOperatorOnly ? "1" : "0"}`;
  const cached = cachedPluginSdkScopedAliasMaps.get(cacheKey);
  if (cached) {
    return cached;
  }
  const aliasMap: Record<string, string> = {};
  for (const subpath of listPluginSdkExportedSubpaths({ modulePath })) {
    if (!includeOperatorOnly && OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS.has(subpath)) {
      continue;
    }
    const candidateMap = {
      src: path.join(packageRoot, "src", "plugin-sdk", `${subpath}.ts`),
      dist: path.join(packageRoot, "dist", "plugin-sdk", `${subpath}.js`),
    } as const;
    for (const kind of orderedKinds) {
      const candidate = candidateMap[kind];
      if (fs.existsSync(candidate)) {
        Object.assign(aliasMap, aliasEntriesForGatewayPackage(`plugin-sdk/${subpath}`, candidate));
        break;
      }
    }
  }
  cachedPluginSdkScopedAliasMaps.set(cacheKey, aliasMap);
  return aliasMap;
}

export function resolveExtensionApiAlias(params: LoaderModuleResolveParams = {}): string | null {
  try {
    const modulePath = resolveLoaderModulePath(params);
    const packageRoot = resolveLoaderPackageRoot({ ...params, modulePath });
    if (!packageRoot) {
      return null;
    }

    const orderedKinds = resolvePluginSdkAliasCandidateOrder({
      modulePath,
      isProduction: process.env.NODE_ENV === "production",
    });
    const candidateMap = {
      src: path.join(packageRoot, "src", "extensionAPI.ts"),
      dist: path.join(packageRoot, "dist", "extensionAPI.js"),
    } as const;
    for (const kind of orderedKinds) {
      const candidate = candidateMap[kind];
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function buildPluginLoaderAliasMap(
  modulePath: string,
  opts?: { includeOperatorOnly?: boolean },
): Record<string, string> {
  const pluginSdkAlias = resolvePluginSdkAliasFile({
    srcFile: "root-alias.cjs",
    distFile: "root-alias.cjs",
    modulePath,
  });
  const extensionApiAlias = resolveExtensionApiAlias({ modulePath });
  return {
    ...(extensionApiAlias ? aliasEntriesForGatewayPackage("extension-api", extensionApiAlias) : {}),
    ...(pluginSdkAlias ? aliasEntriesForGatewayPackage("plugin-sdk", pluginSdkAlias) : {}),
    ...resolvePluginSdkScopedAliasMap({ modulePath, includeOperatorOnly: opts?.includeOperatorOnly }),
  };
}

export function resolvePluginRuntimeModulePath(params: LoaderModuleResolveParams = {}): string | null {
  try {
    const modulePath = resolveLoaderModulePath(params);
    const orderedKinds = resolvePluginSdkAliasCandidateOrder({
      modulePath,
      isProduction: process.env.NODE_ENV === "production",
    });
    const packageRoot = resolveLoaderPackageRoot({ ...params, modulePath });
    const candidates = packageRoot
      ? orderedKinds.map((kind) =>
          kind === "src"
            ? path.join(packageRoot, "src", "plugins", "runtime", "index.ts")
            : path.join(packageRoot, "dist", "plugins", "runtime", "index.js"),
        )
      : [
          path.join(path.dirname(modulePath), "runtime", "index.ts"),
          path.join(path.dirname(modulePath), "runtime", "index.js"),
        ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * The compiled SDK modules a plugin's jiti loader is handed as already loaded,
 * keyed by the alias specifiers (#832).
 *
 * A TypeScript plugin entry gets a jiti loader with tryNative off, and every
 * module jiti loads for it inherits that: the SDK aliases lead into a built
 * install's dist, so jiti transpiled those compiled modules and every chunk
 * they import and evaluated them again, a second module graph with its own
 * copy of all module-level state. jiti consults `virtualModules` by the
 * specifier as written, before aliasing, so answering here gives the plugin
 * Node's own instance, the one the gateway's graph imported.
 *
 * Only compiled targets are answered (a built install); a source target (a
 * runtime run from src) keeps jiti's transform. A target Node refuses to load
 * (a top-level await) is left to jiti, as before. Each module loads on the
 * plugin's first import of it.
 */
function buildNativeSdkModules(
  aliasMap: Record<string, string>,
  requireNative: (target: string) => unknown,
): Record<string, unknown> | undefined {
  const targets = new Map(Object.entries(aliasMap).filter(([, target]) => shouldPreferNativeJiti(target)));
  if (targets.size === 0) {
    return undefined;
  }
  const loaded = new Map<string, { ok: true; value: unknown } | { ok: false }>();
  const load = (specifier: string | symbol) => {
    const target = typeof specifier === "string" ? targets.get(specifier) : undefined;
    if (target === undefined || typeof specifier !== "string") {
      return undefined;
    }
    let entry = loaded.get(specifier);
    if (!entry) {
      try {
        entry = { ok: true, value: requireNative(target) };
      } catch {
        entry = { ok: false };
      }
      loaded.set(specifier, entry);
    }
    return entry;
  };
  return new Proxy({} as Record<string, unknown>, {
    has: (_modules, specifier) => load(specifier)?.ok === true,
    get: (_modules, specifier) => {
      const entry = load(specifier);
      return entry?.ok ? entry.value : undefined;
    },
  });
}

export function buildPluginLoaderJitiOptions(
  aliasMap: Record<string, string>,
  requireNative?: (target: string) => unknown,
) {
  const virtualModules = requireNative ? buildNativeSdkModules(aliasMap, requireNative) : undefined;
  return {
    interopDefault: true,
    // Prefer Node's native sync ESM loader for built dist/*.js modules so
    // bundled plugins and plugin-sdk subpaths stay on the canonical module graph.
    tryNative: true,
    extensions: [".ts", ".tsx", ".mts", ".cts", ".mtsx", ".ctsx", ".js", ".mjs", ".cjs", ".json"],
    // [G1 patch] Jiti's compiled output goes to node_modules/.cache/jiti, the
    // one directory the warm-up instrument watches. Nothing primes it any more:
    // bundled extensions ship compiled and the loader requires them without
    // jiti (#824), so it fills only when a plugin loads from TypeScript source
    // (a tenant's own extension, or a load path pointing at a source checkout).
    fsCache: path.join(path.dirname(import.meta.url.replace("file://", "")), "..", "node_modules", ".cache", "jiti"),
    ...(Object.keys(aliasMap).length > 0
      ? {
          alias: aliasMap,
        }
      : {}),
    ...(virtualModules ? { virtualModules } : {}),
  };
}

export function shouldPreferNativeJiti(modulePath: string): boolean {
  switch (path.extname(modulePath).toLowerCase()) {
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".json":
      return true;
    default:
      return false;
  }
}

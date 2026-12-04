/**
 * Scoped synchronous module resolution hook (`node:module` `registerHooks`)
 * for pre-compiled ESM/CJS operator extensions living outside the gateway
 * package tree (for example `/etc/1p/extensions/<pack>/index.mjs`).
 *
 * Bundled extensions under `dist/extensions/` resolve relative dist chunks
 * natively without Jiti. An external operator pack cannot resolve bare
 * `player-one/plugin-sdk/<subpath>` specifiers through Node's standard
 * `node_modules` walk, so without this hook it falls back to Jiti. Installing
 * one process-wide synchronous hook confined strictly to registered operator
 * extension roots lets Node's `createRequire` load compiled ESM/CJS operator
 * packs natively in single-digit milliseconds while sharing the gateway's exact
 * compiled SDK module graph and singletons.
 */

import * as nodeModule from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isPathInside, safeRealpathSync } from "./path-safety.js";
import { buildPluginLoaderAliasMap, shouldPreferNativeJiti } from "./sdk-alias.js";

type ResolveContext = {
  conditions: string[];
  importAttributes: Record<string, string>;
  parentURL?: string;
};

type ResolveResult = {
  format?: string | null;
  shortCircuit?: boolean;
  url: string;
};

type NextResolve = (specifier: string, context?: ResolveContext) => ResolveResult;

type RegisterHooksFn = (hooks: {
  resolve?: (specifier: string, context: ResolveContext, nextResolve: NextResolve) => ResolveResult;
}) => { deregister?: () => void } | void;

type NativeSdkResolverState = {
  hookInstalled: boolean;
  deregister: (() => void) | null;
  trustedRoots: Set<string>;
  aliasUrls: Map<string, string>;
};

const STATE_KEY = Symbol.for("player-one.plugins.native-sdk-resolver");
const PACKAGE_PREFIX = `${PLAYER_ONE_PACKAGE_NAME}/`;

const state = resolveGlobalSingleton<NativeSdkResolverState>(STATE_KEY, () => ({
  hookInstalled: false,
  deregister: null,
  trustedRoots: new Set<string>(),
  aliasUrls: new Map<string, string>(),
}));

function getRegisterHooks(): RegisterHooksFn | null {
  const candidate = (nodeModule as unknown as { registerHooks?: unknown }).registerHooks;
  return typeof candidate === "function" ? (candidate as RegisterHooksFn) : null;
}

function isParentInsideTrustedRoot(parentURL: string | undefined): boolean {
  if (!parentURL || !parentURL.startsWith("file:")) {
    return false;
  }
  let parentPath: string;
  try {
    parentPath = fileURLToPath(parentURL);
  } catch {
    return false;
  }
  const normalizedParent = safeRealpathSync(parentPath) ?? path.resolve(parentPath);
  for (const root of state.trustedRoots) {
    if (isPathInside(root, normalizedParent)) {
      return true;
    }
  }
  return false;
}

function buildCompiledSdkAliasUrls(modulePath: string): Map<string, string> {
  const rawMap = buildPluginLoaderAliasMap(modulePath, { includeOperatorOnly: true });
  const compiled = new Map<string, string>();
  for (const [specifier, targetPath] of Object.entries(rawMap)) {
    if (!shouldPreferNativeJiti(targetPath)) {
      continue;
    }
    compiled.set(specifier, pathToFileURL(targetPath).href);
  }
  return compiled;
}

function ensureHookInstalled(): boolean {
  if (state.hookInstalled) {
    return true;
  }
  const registerHooks = getRegisterHooks();
  if (!registerHooks) {
    return false;
  }
  const handle = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!specifier.startsWith(PACKAGE_PREFIX)) {
        return nextResolve(specifier, context);
      }
      const mappedUrl = state.aliasUrls.get(specifier);
      if (!mappedUrl) {
        return nextResolve(specifier, context);
      }
      if (!isParentInsideTrustedRoot(context.parentURL)) {
        return nextResolve(specifier, context);
      }
      return {
        url: mappedUrl,
        shortCircuit: true,
      };
    },
  });
  state.hookInstalled = true;
  state.deregister = typeof handle?.deregister === "function" ? handle.deregister : null;
  return true;
}

/**
 * Register a trusted operator extension root so compiled ESM/CJS files inside
 * it can resolve `player-one/plugin-sdk/*` natively against the gateway's
 * compiled `dist/` modules without going through Jiti.
 */
export function registerNativeOperatorSdkRoot(params: { rootDir: string; modulePath?: string }): {
  hooksInstalled: boolean;
  hasCompiledSdk: boolean;
} {
  const resolvedRoot = safeRealpathSync(params.rootDir) ?? path.resolve(params.rootDir);
  state.trustedRoots.add(resolvedRoot);

  const compiled = buildCompiledSdkAliasUrls(params.modulePath ?? fileURLToPath(import.meta.url));
  for (const [specifier, url] of compiled.entries()) {
    state.aliasUrls.set(specifier, url);
  }
  const subpathPrefix = `${PACKAGE_PREFIX}plugin-sdk/`;
  const hasCompiledSdk = Array.from(state.aliasUrls.keys()).some((specifier) => specifier.startsWith(subpathPrefix));
  if (!hasCompiledSdk) {
    return { hooksInstalled: false, hasCompiledSdk: false };
  }
  const hooksInstalled = ensureHookInstalled();
  return { hooksInstalled, hasCompiledSdk };
}

/** Whether Node in this process supports synchronous `module.registerHooks`. */
export function supportsNativeModuleRegisterHooks(): boolean {
  return getRegisterHooks() !== null;
}

/** Test-only reset for native SDK resolver state. */
export function resetNativeOperatorSdkResolverForTest(opts?: { deregister?: boolean }): void {
  state.trustedRoots.clear();
  state.aliasUrls.clear();
  if (opts?.deregister && state.deregister) {
    state.deregister();
    state.deregister = null;
    state.hookInstalled = false;
  }
}

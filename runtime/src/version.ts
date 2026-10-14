import { createRequire } from "node:module";
import { isPlayerOnePackageName } from "./canon/package-name.js";

declare const __PLAYER_ONE_VERSION__: string | undefined;

const PACKAGE_JSON_CANDIDATES = [
  "../package.json",
  "../../package.json",
  "../../../package.json",
  "./package.json",
] as const;

const BUILD_INFO_CANDIDATES = ["../build-info.json", "../../build-info.json", "./build-info.json"] as const;

function readVersionFromJsonCandidates(
  moduleUrl: string,
  candidates: readonly string[],
  opts: { requirePackageName?: boolean } = {},
): string | null {
  try {
    const require = createRequire(moduleUrl);
    for (const candidate of candidates) {
      try {
        const parsed = require(candidate) as { name?: string; version?: string };
        const version = parsed.version?.trim();
        if (!version) {
          continue;
        }
        if (opts.requirePackageName && !isPlayerOnePackageName(parsed.name)) {
          continue;
        }
        return version;
      } catch {
        // ignore missing or unreadable candidate
      }
    }
    return null;
  } catch {
    return null;
  }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

export function readVersionFromPackageJsonForModuleUrl(moduleUrl: string): string | null {
  return readVersionFromJsonCandidates(moduleUrl, PACKAGE_JSON_CANDIDATES, {
    requirePackageName: true,
  });
}

export function readVersionFromBuildInfoForModuleUrl(moduleUrl: string): string | null {
  return readVersionFromJsonCandidates(moduleUrl, BUILD_INFO_CANDIDATES);
}

export function resolveVersionFromModuleUrl(moduleUrl: string): string | null {
  return readVersionFromPackageJsonForModuleUrl(moduleUrl) || readVersionFromBuildInfoForModuleUrl(moduleUrl);
}

export function resolveBinaryVersion(params: {
  moduleUrl: string;
  injectedVersion?: string;
  bundledVersion?: string;
  fallback?: string;
}): string {
  return (
    firstNonEmpty(params.injectedVersion) ||
    resolveVersionFromModuleUrl(params.moduleUrl) ||
    firstNonEmpty(params.bundledVersion) ||
    params.fallback ||
    "0.0.0"
  );
}

export type RuntimeVersionEnv = {
  [key: string]: string | undefined;
};

/**
 * Env name a build path uses to tell `dist/build-info.json` which version is
 * about to be deployed, when it cannot stamp `package.json` before the build.
 */
export const BUILD_INFO_VERSION_ENV = "PLAYER_ONE_BUILD_VERSION" as const;

/**
 * The version `dist/build-info.json` records.
 *
 * The checked-in `package.json` version is the sentinel `0.0.0`; the real one
 * is stamped over it by whichever path is building. The image build stamps
 * `package.json` itself, so reading it is enough there -- as long as the stamp
 * happens BEFORE the build, which is the whole of the 0.3.208 defect: it
 * happened after, so a tenant running 0.3.208 served `version: "0.0.0"` from
 * `build-info.json` while the banner and `status` both said 0.3.208
 * (shakedown abnormality 4). The commit was right, so identity was provable,
 * but a version field that reads 0.0.0 misleads anyone checking the build from
 * disk.
 *
 * The bare-metal host build cannot be fixed by ordering alone: it stamps a
 * STAGED copy of `package.json` that the build never sees. That path passes the
 * same stamp it is about to write in `PLAYER_ONE_BUILD_VERSION`, so both readings
 * come from one value either way.
 *
 * `0.0.0` survives only for a build nothing stamped -- a plain `pnpm build` in
 * a dev checkout, where the sentinel is the honest answer.
 */
export function resolveBuildInfoVersion(params: {
  env?: RuntimeVersionEnv;
  packageVersion?: string | null;
}): string | null {
  const stamped = params.env?.[BUILD_INFO_VERSION_ENV]?.trim();
  if (stamped && stamped !== "0.0.0") {
    return stamped;
  }
  return params.packageVersion?.trim() || null;
}

export const RUNTIME_SERVICE_VERSION_FALLBACK = "unknown";

export function resolveUsableRuntimeVersion(version: string | undefined): string | undefined {
  const trimmed = version?.trim();
  // "0.0.0" is the resolver's hard fallback when module metadata cannot be read.
  // Prefer explicit service/package markers in that edge case.
  if (!trimmed || trimmed === "0.0.0") {
    return undefined;
  }
  return trimmed;
}

export function resolveRuntimeServiceVersion(
  env: RuntimeVersionEnv = process.env as RuntimeVersionEnv,
  fallback = RUNTIME_SERVICE_VERSION_FALLBACK,
): string {
  const runtimeVersion = resolveUsableRuntimeVersion(VERSION);

  return (
    firstNonEmpty(
      env["PLAYER_ONE_VERSION"],
      runtimeVersion,
      env["PLAYER_ONE_SERVICE_VERSION"],
      env["npm_package_version"],
    ) ?? fallback
  );
}

// Single source of truth for the current Player One version.
// - Embedded/bundled builds: injected define or env var.
// - Dev/npm builds: package.json.
export const VERSION = resolveBinaryVersion({
  moduleUrl: import.meta.url,
  injectedVersion: typeof __PLAYER_ONE_VERSION__ === "string" ? __PLAYER_ONE_VERSION__ : undefined,
  bundledVersion: process.env.PLAYER_ONE_BUNDLED_VERSION,
});

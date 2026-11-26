/**
 * The platform's build identity: version, commit and build time.
 *
 * One owner (operator ruling, 2026-08-28: "the platform version is from the
 * runtime now"). The VERSION is the runtime's stamped package.json, the same
 * fact `src/version.ts` resolves for the CLI banner and the runtime service
 * version; the commit and build time come from the `build-info.json` the
 * runtime build writes beside its dist (`scripts/write-build-info.ts`: on an
 * image build from the CI-supplied commit, on a bare-metal deploy from the
 * staged checkout). The plugin's own stamp is no longer read for any of the
 * three: on a same-commit deploy the two stamps differed only in build time,
 * and on mai the plugin's carried the `0.0.0` sentinel and fabricated a date
 * from it at every boot.
 *
 * An unstamped source checkout reports the `0.0.0` sentinel verbatim, the
 * commit from the checkout's git head when one is reachable, and `unknown`
 * for the build time. Nothing here invents a version.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCommitHash } from "../infra/git-commit.js";
import { VERSION } from "../version.js";

export type PlayerOneBuildInfo = {
  /** The platform version: a release tag, or a dev stamp, or the `0.0.0` sentinel. */
  version: string;
  /** The commit the running build was made from, as the build stamped it; `dev` when unknown. */
  commit: string;
  /** ISO-8601 build time as stamped; `unknown` when no stamp is present. */
  builtAt: string;
};

export type PlayerOneBuildStamp = {
  version?: unknown;
  commit?: unknown;
  builtAt?: unknown;
};

export const UNSTAMPED_COMMIT = "dev";
export const UNSTAMPED_BUILT_AT = "unknown";

/**
 * Where the runtime build writes its stamp, relative to the module reading it:
 * `dist/build-info.json` beside a bundled `dist/*.js` chunk, from
 * `dist/<domain>/<module>.js`, or at the package root.
 */
const BUILD_STAMP_CANDIDATES = ["./build-info.json", "../build-info.json", "../../build-info.json"] as const;

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The first parseable build stamp on the candidate walk, or null. */
export function readPlayerOneBuildStamp(moduleUrl: string): PlayerOneBuildStamp | null {
  let moduleDir: string;
  try {
    moduleDir = path.dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
  for (const candidate of BUILD_STAMP_CANDIDATES) {
    try {
      const raw = fs.readFileSync(path.resolve(moduleDir, candidate), "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") {
        return parsed as PlayerOneBuildStamp;
      }
    } catch {
      // missing or unreadable candidate: try the next
    }
  }
  return null;
}

function commitFromCheckout(moduleUrl: string): string | null {
  try {
    return resolveCommitHash({ moduleUrl });
  } catch {
    return null;
  }
}

/**
 * Resolve the build identity. `version` and `moduleUrl` are injectable so the
 * derivation is testable against a fixture tree; the defaults are the running
 * runtime's own.
 */
export function resolvePlayerOneBuildInfo(
  options: {
    moduleUrl?: string;
    version?: string;
    commitFallback?: (moduleUrl: string) => string | null;
  } = {},
): PlayerOneBuildInfo {
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  const stamp = readPlayerOneBuildStamp(moduleUrl);
  const commitFallback = options.commitFallback ?? commitFromCheckout;
  const version = nonEmpty(options.version) ?? VERSION;
  // Only an unstamped source checkout (`0.0.0`) falls back to reading git HEAD.
  // A stamped build must never report a moved checkout's HEAD when build-info.json
  // is missing or incomplete.
  const commit =
    nonEmpty(stamp?.commit) ??
    (version === "0.0.0" ? nonEmpty(commitFallback(moduleUrl)) : undefined) ??
    UNSTAMPED_COMMIT;
  return {
    version,
    commit,
    builtAt: nonEmpty(stamp?.builtAt) ?? UNSTAMPED_BUILT_AT,
  };
}

let cached: PlayerOneBuildInfo | null = null;

/** The running runtime's build identity, resolved once per process. */
export function getPlayerOneBuildInfo(): PlayerOneBuildInfo {
  cached ??= resolvePlayerOneBuildInfo();
  return cached;
}

/** Test seam: forget the cached identity. */
export function resetPlayerOneBuildInfoForTests(): void {
  cached = null;
}

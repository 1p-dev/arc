/**
 * A harness's CLI, found and, where its sessions need it, installed on demand into the persistent tools area. Nothing
 * harness-specific is baked into the image (Frank, 22 Nov 2026: "these should be managed by agents not really embedded
 * in our image or anything like that - that's the point"), so `harness_setup` installs the CLI the first time someone
 * asks for the harness, and the install survives restarts and image rolls because the tools prefix is on the PVC.
 *
 * Only a harness whose ACP command runs its own binary needs it for a session (`kimi acp`, `gemini --acp`,
 * `copilot --acp`); one whose adapter comes through npx brings its own copy (Claude Code, Codex, OpenCode), so its CLI
 * is for the person's headless use alone and is not installed here. A harness on the person's own sign-in (Antigravity
 * CLI) never runs here, only on its paired computer, where it is installed by hand: nothing is installed for it.
 */

import fs from "node:fs";
import path from "node:path";
import { type HarnessDefinition, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { playerOneStatePath } from "../../canon/paths.js";
import { isSemverVersion, satisfiesSemverRange } from "../../infra/semver-range.js";
import { type HarnessNpmRun, harnessNpmInstallArgs } from "./cli-install-npm.js";

/** A cold `npm install -g` of one CLI on a tenant took about a minute; three leaves room for a slow registry. */
const INSTALL_TIMEOUT_MS = 180_000;

/**
 * True when the harness's ACP command starts its own binary on this installation, so a session cannot start here until
 * the CLI is installed. Never for a harness on the person's own sign-in, whose sessions run only on its paired computer.
 */
export function harnessSessionsRunCli(harness: HarnessDefinition): boolean {
  return !harnessRunsOnOwnSignIn(harness.id) && harness.acp.command.trim().split(/\s+/u)[0] === harness.install.binary;
}

/** The persistent prefix global npm installs land in: the image's `NPM_CONFIG_PREFIX`, else the state dir's tools. */
export function harnessToolsPrefix(env: NodeJS.ProcessEnv = process.env): string {
  return env.NPM_CONFIG_PREFIX?.trim() || playerOneStatePath("tools", "npm");
}

/** The harness's CLI, where an image bakes it, on-demand installs land, or the runtime's PATH finds it. */
export function findHarnessCli(harness: HarnessDefinition, env: NodeJS.ProcessEnv = process.env): string | null {
  const { binary, binaryPaths } = harness.install;
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [
    ...binaryPaths,
    path.join(harnessToolsPrefix(env), "bin", binary),
    playerOneStatePath("tools", "npm", "bin", binary),
    ...dirs.map((dir) => path.join(dir, binary)),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** How far up from the binary's real file its own `package.json` is looked for (npm puts it one or two up). */
const PACKAGE_SEARCH_DEPTH = 4;

/** A package manifest bigger than this is not one of a CLI's, and is not read. */
const PACKAGE_JSON_MAX_BYTES = 256 * 1024;

/**
 * The version of the CLI at `cliPath`, from its own package's `package.json`: the nearest one above the binary's real
 * file (npm links the binary into `bin/`) whose name is the harness's package. Never by running the binary, which an
 * old or foreign one could do anything with. Null when none is found or it names no valid version.
 */
export function readHarnessCliVersion(cliPath: string, npmPackage: string | undefined): string | null {
  if (!npmPackage) {
    return null;
  }
  let dir: string;
  try {
    dir = path.dirname(fs.realpathSync(cliPath));
  } catch {
    return null;
  }
  for (let depth = 0; depth < PACKAGE_SEARCH_DEPTH; depth += 1) {
    const manifest = readPackageJson(path.join(dir, "package.json"));
    if (manifest?.name === npmPackage) {
      return typeof manifest.version === "string" && isSemverVersion(manifest.version) ? manifest.version : null;
    }
    const up = path.dirname(dir);
    if (up === dir) {
      break;
    }
    dir = up;
  }
  return null;
}

function readPackageJson(file: string): { name?: unknown; version?: unknown } | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > PACKAGE_JSON_MAX_BYTES) {
      return null;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as { name?: unknown; version?: unknown }) : null;
  } catch {
    return null;
  }
}

/**
 * Why a session cannot start on the CLI at `cliPath`: it is below its definition's `install.minVersion`, said with the
 * version found, the minimum and what to install. Undefined at or above it, for a harness that names no minimum, and
 * for a version that cannot be read, which `harness_setup` passes too (`setup-readiness.ts`).
 */
export function outdatedHarnessCliRefusal(harness: HarnessDefinition, cliPath: string): string | undefined {
  const { binary, minVersion, npmPackage, version: pinned, node } = harness.install;
  const found = minVersion ? readHarnessCliVersion(cliPath, npmPackage) : null;
  if (!minVersion || !found || satisfiesSemverRange(found, `>=${minVersion}`)) {
    return undefined;
  }
  const target = npmPackage && pinned ? `${npmPackage}@${pinned}` : `${binary} ${minVersion} or later`;
  return (
    `${binary} at ${cliPath} is version ${found}, and ${harness.displayName} through Arc needs ${minVersion} or later, ` +
    `so it was not started. Install ${target} over it${node ? ` (it needs Node ${node} or later)` : ""}, then send again.`
  );
}

/**
 * What became of the CLI: not needed by its sessions, already there, installed now, an install that failed (with a
 * short reason of Arc's, never npm's own words), or one held back before it ran: the harness is not allowed here, or
 * its definition pins no version, which no retry changes. One already there carries its version when the definition
 * names a minimum (`install.minVersion`): the version read, or null when it could not be read.
 */
export type HarnessCliState =
  | { needed: false; path: string | null }
  | { needed: true; path: string; installed: "already" | "now"; version?: string | null }
  | { needed: true; path: null; error: string }
  | { needed: true; path: null; held: "not-allowed" | "not-pinned" };

export type HarnessCliDeps = {
  find: (harness: HarnessDefinition) => string | null;
  /** Runs `npm` with these arguments (`cli-install-npm.ts`): its exit code, its own error code, whether it timed out. */
  npm: (args: string[], timeoutMs: number) => Promise<HarnessNpmRun>;
  prefix: () => string;
  now: () => number;
  /** The found CLI's version (`readHarnessCliVersion` when absent). */
  version?: (cliPath: string, harness: HarnessDefinition) => string | null;
};

/** After a failed install the same package is not tried again for this long, so a loop of calls cannot hammer npm. */
export const HARNESS_CLI_RETRY_AFTER_MS = 120_000;

/** The CLI's finder and its one installer, shared by every caller in the process. */
export type HarnessCliInstaller = {
  find: (harness: HarnessDefinition) => string | null;
  /** The CLI, installed when the harness's sessions run it and it is missing. */
  ensure: (harness: HarnessDefinition) => Promise<HarnessCliState>;
};

/**
 * One install per package at a time, and a pause after one fails (security review of lane R, M2): two calls that
 * overlap share one `npm install`, since two writing one prefix can leave it half-written, and several at once can run
 * a small pod out of memory. The package and its version are the definition's, never one an agent names; a harness
 * that names no version is not installed.
 */
export function createHarnessCliInstaller(deps: HarnessCliDeps): HarnessCliInstaller {
  const running = new Map<string, Promise<HarnessCliState>>();
  const failed = new Map<string, { until: number; error: string }>();
  const install = async (harness: HarnessDefinition, spec: string): Promise<HarnessCliState> => {
    const run = await deps
      .npm(harnessNpmInstallArgs(spec, deps.prefix()), INSTALL_TIMEOUT_MS)
      .catch((): HarnessNpmRun => ({ code: null, timedOut: false }));
    const installed = run.code === 0 ? deps.find(harness) : null;
    if (installed) {
      return { needed: true, path: installed, installed: "now" };
    }
    const why = run.missing
      ? "no npm ships beside the Node that runs Arc"
      : run.timedOut
        ? `npm did not finish within ${INSTALL_TIMEOUT_MS / 60_000} minutes`
        : run.code === 0
          ? `npm finished but no ${harness.install.binary} binary was found`
          : `npm failed${run.errorCode ? ` with ${run.errorCode}` : run.code !== null ? ` (exit ${run.code})` : ""}`;
    const error = `${spec} could not be installed: ${why}.`;
    failed.set(spec, { until: deps.now() + HARNESS_CLI_RETRY_AFTER_MS, error });
    return { needed: true, path: null, error };
  };
  return {
    find: (harness) => deps.find(harness),
    ensure: async (harness) => {
      if (!harnessSessionsRunCli(harness)) {
        return { needed: false, path: deps.find(harness) };
      }
      const version = harness.install.version;
      const npmPackage = harness.install.npmPackage;
      const spec = version && npmPackage ? `${npmPackage}@${version}` : undefined;
      // An install already running is joined before the binary is looked for: npm writes it before it has finished,
      // so a second call must not report a CLI it found half-written (re-review of lane R, 3).
      const already = spec ? running.get(spec) : undefined;
      if (already) {
        return await already;
      }
      const found = deps.find(harness);
      if (found) {
        if (!harness.install.minVersion) {
          return { needed: true, path: found, installed: "already" };
        }
        const readVersion =
          deps.version ?? ((cliPath: string) => readHarnessCliVersion(cliPath, harness.install.npmPackage));
        return { needed: true, path: found, installed: "already", version: readVersion(found, harness) };
      }
      if (!spec) {
        return { needed: true, path: null, held: "not-pinned" };
      }
      const cooling = failed.get(spec);
      if (cooling && cooling.until > deps.now()) {
        return { needed: true, path: null, error: `${cooling.error} Try again in a few minutes.` };
      }
      const attempt = install(harness, spec).finally(() => running.delete(spec));
      running.set(spec, attempt);
      return await attempt;
    },
  };
}

/**
 * The one `npm install` Arc runs for a harness's CLI, held to what it needs and nothing of the gateway's (security
 * review of lane R, 22 Nov 2026, H1):
 *
 * - no install scripts (`--ignore-scripts`, as `agents/skills-install.ts` installs): a package's postinstall would run
 *   as the gateway user. Kimi Code 2.7.2's only one moves an old Python `kimi` shim aside; Gemini CLI 0.70.0 and GitHub
 *   Copilot CLI 1.0.114 have none, and Copilot picks its platform binary from its optional dependencies;
 * - the public registry, named on the command line, and no npm config file of the machine's read: `--userconfig` and
 *   `--globalconfig` name two empty files in a fresh private directory, made for the install and removed after (the
 *   user's `~/.npmrc` and the prefix's `etc/npmrc` are agent-writable, so an agent could otherwise point the install
 *   at a registry of its own). Two files, since npm refuses one file for both ("double-loading config "/dev/null" as
 *   "global", previously loaded as "user"", npm 10, seen on a bare-metal host on 22 Nov 2026);
 * - an environment built from scratch: `buildAgentRuntimeBaseEnv` keeps no credential by name (the gateway's own token
 *   among them) and, on the vault-native profile, only the allowed names, and every `npm_config_*` is dropped so
 *   nothing in it reconfigures npm; the cache directory is passed back on its own;
 * - npm started by an absolute path, the copy that ships beside the Node running Arc, run by that Node: never a name
 *   looked up on the PATH, which agents can write (re-review of lane R, 1), and the same on Windows, where a `.cmd`
 *   shim would otherwise need a shell (as `process/exec.ts`'s `resolveNpmArgvForWindows` avoids it);
 * - its own process group, so a deadline ends npm and everything it started;
 * - npm's output kept to its error code (`E404`), never its words, which can carry a registry's text or paths.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildAgentRuntimeBaseEnv } from "../../infra/agent-runtime-env.js";
import { createManagedTempDir } from "../../infra/managed-temp.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { endProcessTree } from "../../process/kill-tree.js";

/** The registry every harness CLI comes from. */
export const HARNESS_NPM_REGISTRY = "https://registry.npmjs.org/";

/**
 * How npm ran: its exit code, its own error code when it printed one, and whether the deadline ended it; `missing` when
 * no npm ships beside the Node running Arc, so nothing ran.
 */
export type HarnessNpmRun = { code: number | null; errorCode?: string; timedOut: boolean; missing?: true };

/** The program and leading arguments that start npm. */
export type HarnessNpmCommand = { file: string; args: string[] };

/**
 * npm's own CLI script beside the Node that runs Arc, run by that Node: `<prefix>/lib/node_modules/npm` for a Node in
 * `<prefix>/bin` (POSIX), `<node dir>/node_modules/npm` on Windows. Null when it ships in neither place.
 */
export function harnessNpmCommand(
  params: { execPath?: string; platform?: NodeJS.Platform; exists?: (file: string) => boolean } = {},
): HarnessNpmCommand | null {
  const execPath = params.execPath ?? process.execPath;
  const platform = params.platform ?? process.platform;
  const exists = params.exists ?? ((file: string) => fs.existsSync(file));
  const paths = platform === "win32" ? path.win32 : path.posix;
  const nodeDir = paths.dirname(execPath);
  const cli = ["npm", "bin", "npm-cli.js"];
  const candidates =
    platform === "win32"
      ? [paths.join(nodeDir, "node_modules", ...cli)]
      : [paths.join(nodeDir, "..", "lib", "node_modules", ...cli)];
  const found = candidates.find((candidate) => exists(candidate));
  return found ? { file: execPath, args: [found] } : null;
}

/** The command line of an install of one exact package version (`<name>@<version>`) into a prefix. */
export function harnessNpmInstallArgs(spec: string, prefix: string): string[] {
  return [
    "install",
    "--global",
    spec,
    "--prefix",
    prefix,
    "--ignore-scripts",
    "--registry",
    HARNESS_NPM_REGISTRY,
    "--no-audit",
    "--no-fund",
    "--loglevel",
    "error",
  ];
}

/** The flags that point npm's user and global config at two files of Arc's, so it reads no config file of the machine's. */
export function harnessNpmConfigArgs(configDir: string): string[] {
  return ["--userconfig", path.join(configDir, "user-npmrc"), "--globalconfig", path.join(configDir, "global-npmrc")];
}

/** Runs the work with a fresh private directory holding the two empty config files, removed after. */
async function withEmptyNpmConfig<T>(work: (configDir: string) => Promise<T>): Promise<T> {
  const configDir = await createManagedTempDir("harness-npm-config-");
  try {
    for (const name of ["user-npmrc", "global-npmrc"]) {
      fs.writeFileSync(path.join(configDir, name), "", { mode: 0o600, flag: "wx" });
    }
    return await work(configDir);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

/** The whole environment npm runs with: an agent child's, less every npm setting, plus the shared cache. */
export function harnessNpmEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = buildAgentRuntimeBaseEnv({ sourceEnv: source, installationProfile: "vault-native" });
  for (const key of Object.keys(env)) {
    if (/^npm_config_/iu.test(key)) {
      delete env[key];
    }
  }
  const cache = source.NPM_CONFIG_CACHE?.trim();
  if (cache) {
    env.NPM_CONFIG_CACHE = cache;
  }
  return env;
}

/** npm's own error code from what it printed (`npm error code E404`, `npm ERR! code EACCES`); never its words. */
export function npmErrorCode(output: string): string | undefined {
  return /npm (?:ERR!|error) code (E[A-Z0-9_]{1,30})\b/u.exec(output)?.[1];
}

/** Bounded: npm's output is read only for its error code, from the end. */
const OUTPUT_KEPT = 8_000;

export async function runHarnessNpmInstall(
  args: string[],
  timeoutMs: number,
  opts: { env?: Record<string, string>; npm?: HarnessNpmCommand | null } = {},
): Promise<HarnessNpmRun> {
  const npm = opts.npm === undefined ? harnessNpmCommand() : opts.npm;
  if (!npm) {
    return { code: null, timedOut: false, missing: true };
  }
  const env = opts.env ?? harnessNpmEnv();
  return await withEmptyNpmConfig((configDir) =>
    spawnNpm(npm, [...args, ...harnessNpmConfigArgs(configDir)], env, timeoutMs),
  );
}

async function spawnNpm(
  npm: HarnessNpmCommand,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<HarnessNpmRun> {
  let pid: number | undefined;
  try {
    return await withTimeout(
      () =>
        new Promise<HarnessNpmRun>((resolve, reject) => {
          const child = spawn(npm.file, [...npm.args, ...args], {
            env,
            stdio: ["ignore", "ignore", "pipe"],
            detached: process.platform !== "win32",
          });
          pid = child.pid;
          let output = "";
          child.stderr?.on("data", (chunk: Buffer) => {
            output = (output + chunk.toString("utf8")).slice(-OUTPUT_KEPT);
          });
          child.on("error", reject);
          child.on("close", (code) => {
            const errorCode = npmErrorCode(output);
            resolve({ code, ...(errorCode ? { errorCode } : {}), timedOut: false });
          });
        }),
      { timeoutMs, label: "harness CLI install" },
    );
  } catch (error) {
    if (pid) {
      await endProcessTree(pid, { graceMs: 2_000 });
    }
    const errno = (error as { code?: unknown } | undefined)?.code;
    return {
      code: null,
      ...(typeof errno === "string" && /^E[A-Z0-9_]{1,30}$/u.test(errno) ? { errorCode: errno } : {}),
      timedOut: TimeoutError.is(error),
    };
  }
}

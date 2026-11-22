/**
 * A harness's CLI, found and, where its sessions need it, installed on demand into the persistent tools area. Nothing
 * harness-specific is baked into the image (Frank, 22 Nov 2026: "these should be managed by agents not really embedded
 * in our image or anything like that - that's the point"), so `harness_setup` installs the CLI the first time someone
 * asks for the harness, and the install survives restarts and image rolls because the tools prefix is on the PVC.
 *
 * Only a harness whose ACP command runs its own binary needs it for a session (`kimi acp`, `gemini --acp`,
 * `copilot --acp`); one whose adapter comes through npx brings its own copy (Claude Code, Codex, OpenCode), so its CLI
 * is for the person's headless use alone and is not installed here.
 */

import fs from "node:fs";
import path from "node:path";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { playerOneStatePath } from "../../canon/paths.js";

/** A cold `npm install -g` of one CLI on a tenant took about a minute; three leaves room for a slow registry. */
const INSTALL_TIMEOUT_MS = 180_000;

/** True when the harness's ACP command starts its own binary, so a session cannot start until the CLI is installed. */
export function harnessSessionsRunCli(harness: HarnessDefinition): boolean {
  return harness.acp.command.trim().split(/\s+/u)[0] === harness.install.binary;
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

/** What became of the CLI: not needed by its sessions, already there, installed now, or an install that failed. */
export type HarnessCliState =
  | { needed: false; path: string | null }
  | { needed: true; path: string; installed: "already" | "now" }
  | { needed: true; path: null; error: string };

export type HarnessCliDeps = {
  find: (harness: HarnessDefinition) => string | null;
  /** Runs `npm` with these arguments; resolves with its exit code and the end of what it printed. */
  npm: (args: string[], timeoutMs: number) => Promise<{ code: number | null; output: string; timedOut: boolean }>;
  prefix: () => string;
  prefixFromEnv: () => boolean;
};

/** The last lines of npm's output, enough to name the cause and never a page of it. */
function tail(output: string): string {
  return output.trim().split("\n").slice(-4).join(" ").slice(0, 400);
}

/**
 * The CLI, installed when the harness's sessions run it and it is missing. The package is the definition's, never one
 * an agent names, and it goes into the persistent prefix (`--prefix` when the environment names none).
 */
export async function ensureHarnessCli(harness: HarnessDefinition, deps: HarnessCliDeps): Promise<HarnessCliState> {
  const found = deps.find(harness);
  if (!harnessSessionsRunCli(harness)) {
    return { needed: false, path: found };
  }
  if (found) {
    return { needed: true, path: found, installed: "already" };
  }
  const args = [
    "install",
    "-g",
    harness.install.npmPackage,
    ...(deps.prefixFromEnv() ? [] : ["--prefix", deps.prefix()]),
  ];
  const run = await deps.npm(args, INSTALL_TIMEOUT_MS).catch((error: unknown) => ({
    code: null,
    output: error instanceof Error ? error.message : String(error),
    timedOut: false,
  }));
  const installed = run.code === 0 ? deps.find(harness) : null;
  if (installed) {
    return { needed: true, path: installed, installed: "now" };
  }
  const why = run.timedOut
    ? `npm did not finish within ${INSTALL_TIMEOUT_MS / 60_000} minutes`
    : run.code === 0
      ? `npm finished but no ${harness.install.binary} binary is on the PATH`
      : `npm failed: ${tail(run.output) || `exit ${run.code ?? "unknown"}`}`;
  return { needed: true, path: null, error: `${harness.install.npmPackage} could not be installed (${why}).` };
}

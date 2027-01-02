/**
 * Runs a script in a child process where the engine does not optimize patterns. A process that has compiled much code
 * does the same, and there `[...]+` over about 4 million characters ends in "Maximum call stack size exceeded"; a small
 * test process never shows it.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaleTestTimeout } from "./timeout-scale.js";

const runtimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** A file of the runtime folder (`src/...`, `extensions/...`) as the quoted URL a child script can import. */
export function runtimeModuleUrl(file: string): string {
  return JSON.stringify(pathToFileURL(path.join(runtimeDir, file)).href);
}

/** Six million characters of base64: a picture of 4.5 MB. */
export const SIX_MILLION_BASE64 = `const data = "iVBORw0K".repeat(750_000);`;

/** Runs `script` and gives back the last line it printed, or the child's own error when it printed nothing or timed out. */
export function inChild(script: string, flags: string[] = ["--no-regexp-optimization"]): string {
  const child = spawnSync(process.execPath, [...flags, "--import", "tsx", "--input-type=module", "-e", script], {
    cwd: runtimeDir,
    encoding: "utf8",
    timeout: scaleTestTimeout(100_000),
  });
  if (child.error) {
    return `child did not finish (${child.error.message}): ${child.stderr.slice(-600)}`;
  }
  return child.stdout.trim().split("\n").at(-1) || child.stderr.slice(-600);
}

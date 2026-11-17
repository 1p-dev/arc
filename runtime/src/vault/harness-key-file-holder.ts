import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseVaultMaterialDirName, vaultMaterialSweepRoots } from "./material-dirs.js";

/**
 * One key file, held by the Vault's own launcher for as long as it is wanted.
 *
 * `player-one-vault file NAME=vault:{id} -- sh -c '<script>'` writes the value
 * to an owner-only file, puts its path in `NAME` for its child, and removes the
 * file when that child ends. The child here prints the path and then waits on
 * its standard input, so the file lives until the gateway closes that pipe, and
 * it ends by itself, file included, if the gateway dies: the pipe closes.
 * Nothing new writes a secret, and the gateway only ever reads a path.
 */

const READY_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 5_000;
/** The one binding of a holder is the launcher's first file. */
const FIRST_MATERIAL = /^(\/\S+\/(\.player-one-vault-materials-[^/\s]+)\/material-1)(?:\s|$)/u;

export type KeyFileHolderParams = {
  launcher: string;
  /** The variable the launcher puts the path in: already checked against `P1_KEY_FILE_<NAME>`. */
  env: string;
  itemId: string;
  /** The broker capability for the item, handed to the launcher in its environment. */
  capability: string;
  baseEnv: Record<string, string>;
  spawnProcess?: typeof spawn;
  readyTimeoutMs?: number;
};

export function holderScript(env: string): string {
  return `printf '%s\\n' "$${env}"; exec cat >/dev/null`;
}

/**
 * The launcher's directory, found by the pid in its name, for when the path it
 * printed did not come through: its output passes a filter that replaces any
 * run of bytes equal to a value it holds, and a short value can sit inside a path.
 */
function findOwnMaterial(pid: number | undefined, env: Record<string, string>): string | undefined {
  if (pid === undefined) {
    return undefined;
  }
  for (const root of vaultMaterialSweepRoots(env)) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const parsed = parseVaultMaterialDirName(name);
      const file = path.join(root, name, "material-1");
      if (parsed?.kind === "launcher-pid" && parsed.pid === pid && fs.existsSync(file)) {
        return file;
      }
    }
  }
  return undefined;
}

/** The path must be the launcher's own file: its directory name (and its pid, when the name carries one), a plain file, owner-only, ours. */
function ownFileOrThrow(file: string, launcherPid: number | undefined): void {
  const named = parseVaultMaterialDirName(path.basename(path.dirname(file)));
  if (!named || (named.kind === "launcher-pid" && launcherPid !== undefined && named.pid !== launcherPid)) {
    throw new Error("the launcher named a file that is not one of its own");
  }
  const stats = fs.lstatSync(file);
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!stats.isFile() || (stats.mode & 0o077) !== 0 || (uid !== undefined && stats.uid !== uid)) {
    throw new Error("the launcher's file is not an owner-only file of this user");
  }
}

/**
 * Ends the holder and so removes its file: the pipe closes, `cat` ends, the
 * launcher removes the directory. A launcher that has not ended in time is
 * terminated, then killed; a killed one leaves the directory to the sweep.
 */
export async function stopKeyFileHolder(child: ChildProcessWithoutNullStreams, graceMs = STOP_GRACE_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(terminate);
      clearTimeout(kill);
      resolve();
    };
    const terminate = setTimeout(() => child.kill("SIGTERM"), graceMs);
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs * 2);
    child.once("exit", done);
    child.stdin.end();
  });
}

/**
 * Starts the launcher and answers the path of the file it wrote, once the
 * launcher has printed it. Fails, with the process ended, when it exits first,
 * says nothing within ten seconds, or names something that is not one of its
 * own files.
 */
export async function startKeyFileHolder(
  params: KeyFileHolderParams,
): Promise<{ path: string; child: ChildProcessWithoutNullStreams }> {
  const child = (params.spawnProcess ?? spawn)(
    params.launcher,
    ["file", `${params.env}=vault:{${params.itemId}}`, "--", "/bin/sh", "-c", holderScript(params.env)],
    {
      env: {
        ...params.baseEnv,
        PLAYER_ONE_VAULT_REF_CAPABILITIES: JSON.stringify({ [params.itemId]: params.capability }),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin.on("error", () => {});
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-400);
  });
  const failure = (reason: string) =>
    new Error(`${reason}${stderr.trim() ? ` (${stderr.trim().replace(/\s+/gu, " ")})` : ""}`);
  try {
    const printed = await new Promise<string>((resolve, reject) => {
      const found = (): string | undefined =>
        FIRST_MATERIAL.exec(`${stdout}\n`)?.[1] ??
        (stdout.length > 0 ? findOwnMaterial(child.pid, params.baseEnv) : undefined);
      const timer = setTimeout(() => {
        const late = findOwnMaterial(child.pid, params.baseEnv);
        return late ? settle(late) : reject(failure("the launcher did not say where it put the file"));
      }, params.readyTimeoutMs ?? READY_TIMEOUT_MS);
      const settle = (file: string) => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.stdout.resume();
        resolve(file);
      };
      const onData = (chunk: Buffer | string) => {
        stdout += String(chunk);
        // The path ends the first line; the launcher's output filter may hold the last byte back, so the line is not waited for.
        const file = found();
        if (file) {
          settle(file);
        }
      };
      child.stdout.on("data", onData);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(failure(`the launcher could not start: ${error.message}`));
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(failure("the launcher ended before it wrote the file"));
      });
    });
    ownFileOrThrow(printed, child.pid);
    return { path: printed, child };
  } catch (error) {
    await stopKeyFileHolder(child, 1_000);
    throw error;
  }
}

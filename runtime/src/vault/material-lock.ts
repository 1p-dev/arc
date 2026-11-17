import { spawn } from "node:child_process";

/**
 * The lock the Go helper holds on its key-file directory (`lockMaterialDirectory` in
 * `services/vault/internal/app/material_lock_linux.go`) and this is the sweep's half.
 *
 * The helper takes an exclusive `flock` on the directory itself before it writes a key,
 * and the command it starts inherits the descriptor, so the lock is held until every
 * process that has it is gone: the launcher, or the command of a launcher that was killed.
 * Unlike the pid in the directory's name or a scan of `/proc`, it does not depend on the
 * launcher being in the gateway's pid namespace, and it needs no knowledge of what the
 * command is doing with the file.
 *
 * Node has no `flock`, and no addon is worth adding for one call. util-linux's `flock`
 * takes a descriptor number, and a lock belongs to the open file description, which the
 * child shares with this process. So the sweep hands `flock` the directory descriptor it
 * already holds: the tool takes the lock on it and exits, and the lock then stays held by
 * the sweep's own descriptor until the sweep closes it. That is what keeps a directory
 * locked while the sweep removes it, with no second process to keep alive.
 */

/** `taken`: the directory was free and now belongs to this descriptor until it is closed. `held`: someone else has it. `unknown`: it could not be tried. */
export type DirectoryLockResult = "taken" | "held" | "unknown";

export type TryLockOptions = {
  /** The tool to run. A test points it at something else. */
  command?: string;
  /** How long to wait for the tool before giving up. It never waits for the lock itself. */
  timeoutMs?: number;
};

/** `flock`'s exit status for "the lock is held" (`-E`), so a failure of the tool itself (exit 71, 64) is not read as a held lock. */
const CONFLICT_EXIT = 75;

/** The tool does not wait for the lock (`-n`), so this is only for one that cannot start or cannot finish. */
const DEFAULT_TIMEOUT_MS = 5_000;

/** A fixed search path: the gateway's own PATH is not trusted to name the tool. */
const TOOL_PATH = "/usr/bin:/bin";

/**
 * Tries the exclusive lock on the directory open at `fd`, without waiting, and on `taken`
 * keeps it until `fd` is closed. Never rejects: a tool that is missing, fails or takes too
 * long is `unknown`, and the caller falls back to the other signals.
 */
export function tryLockDirectory(fd: number, options: TryLockOptions = {}): Promise<DirectoryLockResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: DirectoryLockResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    try {
      // The directory is descriptor 3 in the tool, the same open file description as `fd`.
      const child = spawn(options.command ?? "flock", ["-n", "-x", "-E", String(CONFLICT_EXIT), "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
        env: { PATH: TOOL_PATH },
      });
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish("unknown");
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      child.once("error", () => finish("unknown"));
      child.once("exit", (code) => finish(code === 0 ? "taken" : code === CONFLICT_EXIT ? "held" : "unknown"));
    } catch {
      finish("unknown");
    }
  });
}

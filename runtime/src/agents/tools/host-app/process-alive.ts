/**
 * Process liveness and local port occupancy probes for host-app supervision.
 *
 * Used to detect when an original instance of a managed app is already serving
 * (so a duplicate launch does not count as a crash or overwrite the registry to
 * `failed`). All probes fail safe (never throw into the supervisor).
 */

import * as fsSync from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { withTimeout } from "../../../infra/timeout.js";

const INTERPRETER_BASENAMES = new Set(["node", "nodejs", "python", "python3", "sh", "bash", "dash", "zsh", "env"]);

function expectedCmdlineTokens(argv: readonly string[]): string[] {
  const first = argv[0]?.trim();
  if (!first) {
    return [];
  }
  const cmdBase = path.basename(first).toLowerCase();
  const tokens = [cmdBase];
  if (INTERPRETER_BASENAMES.has(cmdBase)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]?.trim();
      if (!arg || arg.startsWith("-")) {
        continue;
      }
      tokens.push(path.basename(arg).toLowerCase());
      break;
    }
  }
  return tokens;
}

/**
 * Verify that `pid` is alive and (on Linux, where `/proc/<pid>/cmdline` is
 * readable) still matches the managed app's executable/script, preventing false
 * positives from OS PID reuse across container restarts.
 */
export function isHostAppProcessAlive(pid: number, argv: readonly string[]): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }
    if (code !== "EPERM") {
      return false;
    }
  }

  if (process.platform !== "linux") {
    return true;
  }
  const expected = expectedCmdlineTokens(argv);
  if (expected.length === 0) {
    return true;
  }
  try {
    const raw = fsSync.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    const cmdTokens = raw
      .split("\0")
      .filter((t) => t.length > 0)
      .map((t) => path.basename(t).toLowerCase());
    if (cmdTokens.length === 0) {
      return false;
    }
    return expected.every((token) => cmdTokens.some((c) => c === token || c.includes(token)));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") {
      return false;
    }
    // Unreadable procfs (e.g. restricted container): fall back to kill(pid, 0) result.
    return true;
  }
}

const PORT_PROBE_TIMEOUT_MS = 250;

/**
 * Quick loopback TCP probe to check whether something is already listening on
 * `port`. Bounded via `infra/timeout.ts` so a stalled socket never blocks exit
 * handling.
 */
export async function isLoopbackPortOccupied(port: number, timeoutMs = PORT_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false;
  }
  let socket: net.Socket | undefined;
  try {
    return await withTimeout(
      (signal) =>
        new Promise<boolean>((resolve) => {
          const s = net.createConnection({ host: "127.0.0.1", port });
          socket = s;
          let settled = false;
          const done = (occupied: boolean) => {
            if (settled) {
              return;
            }
            settled = true;
            s.destroy();
            resolve(occupied);
          };
          signal.addEventListener("abort", () => done(false), { once: true });
          s.once("connect", () => done(true));
          s.once("error", () => done(false));
        }),
      { timeoutMs, label: `host-app port probe ${port}` },
    );
  } catch {
    socket?.destroy();
    return false;
  }
}

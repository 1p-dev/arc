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

interface ExpectedCmdline {
  cmdBase: string;
  scriptArg?: string;
}

function expectedCmdline(argv: readonly string[]): ExpectedCmdline | null {
  const first = argv[0]?.trim();
  if (!first) {
    return null;
  }
  const cmdBase = path.basename(first).toLowerCase();
  if (INTERPRETER_BASENAMES.has(cmdBase)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]?.trim();
      if (!arg || arg.startsWith("-")) {
        continue;
      }
      return { cmdBase, scriptArg: arg.toLowerCase() };
    }
  }
  return { cmdBase };
}

/**
 * Read a process's Linux start time (`/proc/<pid>/stat` field 22, clock ticks
 * since boot) so persisted PIDs cannot match a recycled PID after a restart.
 */
export function readProcessStartTime(pid: number | undefined): string | undefined {
  if (process.platform !== "linux" || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const stat = fsSync.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) {
      return undefined;
    }
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/);
    // Field 3 (state) is index 0; field 22 (starttime) is index 19.
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

function argMatchesScript(rawArg: string, expectedScript: string): boolean {
  const normalizedArg = rawArg.replace(/\\/g, "/").toLowerCase();
  const normalizedExpected = expectedScript.replace(/\\/g, "/").toLowerCase();
  if (normalizedExpected.includes("/")) {
    const trimmed = normalizedExpected.replace(/^\.\//, "");
    return normalizedArg === normalizedExpected || normalizedArg === trimmed || normalizedArg.endsWith(`/${trimmed}`);
  }
  return path.basename(normalizedArg) === normalizedExpected;
}

/**
 * Verify that `pid` is alive and (on Linux, where `/proc/<pid>` is readable)
 * still matches the managed app's executable/script and recorded start time,
 * preventing false positives from OS PID reuse across container restarts.
 */
export function isHostAppProcessAlive(pid: number, argv: readonly string[], expectedStartTime?: string): boolean {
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
  if (expectedStartTime !== undefined) {
    const liveStartTime = readProcessStartTime(pid);
    if (!liveStartTime || liveStartTime !== expectedStartTime) {
      return false;
    }
  }
  const expected = expectedCmdline(argv);
  if (!expected) {
    return true;
  }
  try {
    const raw = fsSync.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    const rawArgs = raw.split("\0").filter((t) => t.length > 0);
    if (rawArgs.length === 0) {
      return false;
    }
    const cmdBasenames = rawArgs.map((t) => path.basename(t).toLowerCase());
    if (!cmdBasenames.includes(expected.cmdBase)) {
      return false;
    }
    if (expected.scriptArg !== undefined) {
      return rawArgs.slice(1).some((arg) => argMatchesScript(arg, expected.scriptArg!));
    }
    return true;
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
 * handling or provider health reads.
 */
export async function isLoopbackPortOccupied(
  port: number,
  timeoutMs = PORT_PROBE_TIMEOUT_MS,
  host = "127.0.0.1",
): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false;
  }
  const normalizedHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  let socket: net.Socket | undefined;
  try {
    return await withTimeout(
      (signal) =>
        new Promise<boolean>((resolve) => {
          const s = net.createConnection({ host: normalizedHost || "127.0.0.1", port });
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

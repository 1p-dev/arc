/**
 * Starting and stopping one gateway child, and knowing when it is really up or
 * really gone.
 *
 * The child runs `src/index.ts` through tsx rather than `dist/index.js`, which
 * is what the old `test/helpers/gateway-e2e-harness.ts` spawned: in a lane worktree
 * `runtime/dist` is a symlink into the shared checkout, so a dist child runs
 * whatever that tree last built and never the branch under test. The cost is a
 * transpile per boot, about thirteen seconds warm, and no build at all.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sleep } from "../../src/utils.js";

const runtimeRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

export const START_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 15_000;
export const POLL_MS = 100;
const PORT_RELEASE_TIMEOUT_MS = 10_000;

/** A gateway child as it is spawned here: stdin ignored, stdout and stderr piped. */
export type GatewayChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * Whether the child has exited, either way. A child killed by a signal keeps
 * `exitCode` null for good and carries `signalCode` instead, so a check on
 * `exitCode` alone waits for an `exit` event that has already fired.
 */
function hasExited(child: GatewayChild): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * One line of evidence about the run itself: when an instance was ready, what
 * its boot cost, when a journey killed it. The e2e config runs vitest `silent`,
 * so a `console.log` never reaches a CI lane's log; when the battery names its
 * output directory (`TEST_ALL_OUT`), the line is also appended to
 * `a2a-run-timeline.log` there, which the battery uploads with the lane's log.
 */
export function recordRunLine(line: string): void {
  const stamped = `[${new Date().toISOString()}] ${line}`;
  console.log(stamped);
  const out = process.env.TEST_ALL_OUT?.trim();
  if (out) {
    try {
      fs.appendFileSync(path.join(out, "a2a-run-timeline.log"), `${stamped}\n`);
    } catch {
      // Evidence is best effort; the run itself must not fail over it.
    }
  }
}

/** Every child this process started, so a crash cannot leave a gateway behind. */
const liveChildren = new Set<GatewayChild>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const child of liveChildren) {
      if (!hasExited(child)) {
        signalGroup(child, "SIGKILL");
      }
    }
  });
}

/**
 * A gateway port is drawn from 10000-19999, below the harness ports (20000 and
 * up, `harness-provider.ts`) and below the kernel's ephemeral range (32768 and
 * up on Linux).
 *
 * A port taken with `listen(0)` and released goes back into the ephemeral pool,
 * and a gateway does not hold it again until it listens, which on a restart is
 * most of a minute into the boot. In that window the flowdown local bridge,
 * which listens on port 0, was handed the gateway's own port (battery
 * 43650113195, v4.0.30), and the boot then died with "another gateway instance
 * is already listening" on a pid that was itself. Nothing that asks the kernel
 * for a port is handed one from this range.
 */
const GATEWAY_PORT_FLOOR = 10_000;
const GATEWAY_PORT_SPAN = 10_000;
/** Handed out in this process, so concurrent instances never share one. */
const reservedGatewayPorts = new Set<number>();

async function canBind(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export async function getFreePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = GATEWAY_PORT_FLOOR + Math.floor(Math.random() * GATEWAY_PORT_SPAN);
    if (reservedGatewayPorts.has(port)) {
      continue;
    }
    reservedGatewayPorts.add(port);
    if (await canBind(port)) {
      return port;
    }
  }
  throw new Error(`no free gateway port in ${GATEWAY_PORT_FLOOR}-${GATEWAY_PORT_FLOOR + GATEWAY_PORT_SPAN - 1}`);
}

async function isPortOpen(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function isHealthy(port: number): Promise<boolean> {
  return await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) })
    .then((response) => response.ok)
    .catch(() => false);
}

/** The child's own output, which is where the reason for almost any boot or connect failure is. */
export function describeChild(streams: { stdout: string[]; stderr: string[] }): string {
  return `--- stdout ---\n${streams.stdout.join("")}\n--- stderr ---\n${streams.stderr.join("")}`;
}

/**
 * Spawn the gateway and wait until it is READY, which is not the same as
 * listening: a restart binds the port noticeably before it will serve, and a
 * fixture that returns on the bind hands the caller a connect that times out.
 * `/healthz` is the liveness endpoint, so ask it.
 *
 * Separate from starting an instance because a restart does exactly this again,
 * on the same home, port and config, and must not prepare a second one of any
 * of them.
 */
export async function spawnGateway(params: {
  name: string;
  port: number;
  env: NodeJS.ProcessEnv;
  stdout: string[];
  stderr: string[];
  startTimeoutMs: number;
}): Promise<GatewayChild> {
  installExitHook();
  const { name, port, env, stdout, stderr } = params;
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "src/index.ts",
      "gateway",
      "--port",
      String(port),
      "--bind",
      "loopback",
      "--allow-unconfigured",
    ],
    // `detached` makes the child a process-group LEADER, which is the only way
    // to kill what it spawns. A gateway is not a single process: it restarts
    // itself about a minute after a first full boot, and anything it forks is
    // in its group. Not unref'd -- the parent still owns its lifetime.
    { cwd: runtimeRoot, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  liveChildren.add(child);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => stdout.push(chunk));
  child.stderr.on("data", (chunk: string) => stderr.push(chunk));

  try {
    const spawnedAt = Date.now();
    const deadline = spawnedAt + params.startTimeoutMs;
    while (Date.now() < deadline) {
      if (hasExited(child)) {
        throw new Error(
          `instance "${name}" exited before listening (code=${String(child.exitCode)} signal=${String(child.signalCode)})\n${describeChild({ stdout, stderr })}`,
        );
      }
      if ((await isPortOpen(port)) && (await isHealthy(port))) {
        // One line per boot, so a slow boot in a CI run is a number and not a feeling.
        recordRunLine(`[instance ${name}] ready on ${port} in ${Date.now() - spawnedAt} ms (spawn to /healthz)`);
        return child;
      }
      await sleep(POLL_MS);
    }
    throw new Error(`instance "${name}" was not ready on ${port} in time\n${describeChild({ stdout, stderr })}`);
  } catch (error) {
    // Never guarded on `killed`; see stopGateway. The group, not the child.
    if (!hasExited(child)) {
      signalGroup(child, "SIGKILL");
    }
    liveChildren.delete(child);
    throw error;
  }
}

/**
 * Signal the child's whole process GROUP, falling back to the child alone.
 *
 * `process.kill(-pid)` addresses the group, which needs the child to be a group
 * leader -- hence `detached: true` at the spawn. The sign is load-bearing and
 * the guard below is not decoration: a negative pid that is not a real group
 * would be a signal to something else, and `-0` is this process's own group.
 */
function signalGroup(child: GatewayChild, signal: NodeJS.Signals): void {
  const { pid } = child;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    return;
  }
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // No such group: the leader is already gone, or it never became one.
  }
  try {
    child.kill(signal);
  } catch {
    // Already dead.
  }
}

/**
 * Stop a child and wait until the port it held is free again.
 *
 * `child.killed` means a signal was SENT, not that the process died, so the
 * SIGKILL fallback must NOT be guarded on it: the SIGTERM above has already set
 * it, and the fallback could never fire. A gateway slower than the grace period
 * then survives its own teardown and keeps the port, which the next boot
 * reports as `another gateway instance is already listening on
 * ws://127.0.0.1:<port>`, naming a pid the fixture believes it killed.
 *
 * Waiting for the exit is not enough either: a restart rebinds the same port,
 * and the listener is released when the process is really gone.
 */
export async function stopGateway(child: GatewayChild, port: number): Promise<void> {
  if (!hasExited(child) && !child.killed) {
    signalGroup(child, "SIGTERM");
  }
  const exited = await Promise.race([
    new Promise<boolean>((resolve) => {
      if (hasExited(child)) {
        resolve(true);
        return;
      }
      child.once("exit", () => resolve(true));
    }),
    sleep(STOP_TIMEOUT_MS).then(() => false),
  ]);
  if (!exited && !hasExited(child)) {
    signalGroup(child, "SIGKILL");
    await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), sleep(STOP_TIMEOUT_MS)]);
  }
  // The leader can exit while a process it spawned keeps the port. Sweep the
  // group again regardless of how the leader went.
  signalGroup(child, "SIGKILL");
  liveChildren.delete(child);
  const deadline = Date.now() + PORT_RELEASE_TIMEOUT_MS;
  while (Date.now() < deadline && (await isPortOpen(port))) {
    await sleep(POLL_MS);
  }
  if (await isPortOpen(port)) {
    throw new Error(
      `port ${port} is STILL HELD after stopping pid ${String(child.pid)} and its group. ` +
        "Something outlived the teardown; find it before running again, or it will collect. " +
        "(`pgrep -af 'index.ts gateway'`.)",
    );
  }
}

/**
 * A crash, not a shutdown: SIGKILL the child's whole group and wait until it is
 * gone. Nothing is flushed and no shutdown hook runs, so what is on disk
 * afterwards is what a power cut would leave. The port is NOT awaited here:
 * `stopGateway`, which a restart calls first, does that.
 */
export async function killGateway(child: GatewayChild): Promise<void> {
  if (hasExited(child)) {
    return;
  }
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  signalGroup(child, "SIGKILL");
  await Promise.race([gone, sleep(STOP_TIMEOUT_MS)]);
  if (!hasExited(child)) {
    throw new Error(`pid ${String(child.pid)} was sent SIGKILL and has not exited`);
  }
}

/**
 * The newest boot timing summary a gateway has written (`infra/boot-profiler.ts`,
 * printed once boot settles and again at ready): its header line and the
 * slowest rows by wall time, read from the instance's own log file and its
 * captured output. Empty when it has written none yet.
 */
export function newestBootSummary(params: { logPath: string; stdout: string[]; rows?: number }): string {
  let text = params.stdout.join("");
  try {
    text += `\n${fs.readFileSync(params.logPath, "utf8")}`;
  } catch {
    // No log file yet: the captured output is all there is.
  }
  // The file logger escapes the record's newlines inside one JSON line; undo that first.
  const lines = text.replaceAll("\\n", "\n").split("\n");
  const at = lines.findLastIndex((line) => line.includes("===== boot timing summary"));
  if (at === -1) {
    return "";
  }
  // A record in the JSON file log ends in `"` and the logger's own fields: keep the text only.
  const clean = (line: string) => line.replace(/"[,}].*$/, "");
  const header = clean(lines[at].slice(lines[at].indexOf("[boot] =====")));
  const byWall = lines.findIndex((line, index) => index > at && line.includes("-- by wall time --"));
  const rows = byWall === -1 ? [] : lines.slice(byWall + 2, byWall + 2 + (params.rows ?? 8));
  return [header, ...rows.map(clean)].join("\n");
}

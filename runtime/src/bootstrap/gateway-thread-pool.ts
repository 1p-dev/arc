import fs from "node:fs";

// No project imports: a test loads this file in a fresh Node process to
// show the size takes effect there.

/**
 * libuv's thread pool size for the gateway process.
 *
 * Every `fs.promises` call (and dns.lookup, crypto's scrypt, zlib) runs on
 * libuv's thread pool, which has 4 threads unless UV_THREADPOOL_SIZE says
 * otherwise. Each file-watcher subscribe (`@parcel/watcher`) holds one pool
 * thread while it walks its whole tree, and the subscribes queue on one lock,
 * so the boot's four watch roots held all four threads for 18-29 s: every file
 * read in the gateway waited behind them, and the first turns after a restart
 * spent about 20 s building their prompts. Measured with four subscribes over
 * generated trees, the worst file read was the whole walk at 4 threads and
 * under 125 ms at 8; resident memory did not change measurably.
 */
export const GATEWAY_THREAD_POOL_SIZE = 8;

const POOL_SIZE_ENV = "UV_THREADPOOL_SIZE";

export type GatewayThreadPoolResult =
  | { applied: false; reason: "not-gateway" | "operator-set" }
  | { applied: true; size: number };

/**
 * Sizes the thread pool for a `gateway` command, unless the operator set
 * UV_THREADPOOL_SIZE themselves (their value always wins).
 *
 * libuv reads the variable once, when the pool first takes work, so this must
 * run before anything in the process touches the pool. It sets the variable,
 * starts the pool with one stat, then removes the variable again: the gateway
 * keeps its larger pool, and the shells, harnesses and plugins it starts
 * inherit no setting they did not have.
 */
export async function sizeGatewayThreadPool(params: {
  /** The CLI's primary command (`getPrimaryCommand(process.argv)`). */
  command: string | null;
  env?: NodeJS.ProcessEnv;
  startPool?: () => Promise<unknown>;
}): Promise<GatewayThreadPoolResult> {
  const env = params.env ?? process.env;
  if (params.command !== "gateway") {
    return { applied: false, reason: "not-gateway" };
  }
  if (env[POOL_SIZE_ENV]?.trim()) {
    return { applied: false, reason: "operator-set" };
  }
  env[POOL_SIZE_ENV] = String(GATEWAY_THREAD_POOL_SIZE);
  recordSizing(GATEWAY_THREAD_POOL_SIZE);
  try {
    await (params.startPool ?? (() => fs.promises.stat(process.execPath)))();
  } catch {
    // The stat only starts the pool; its answer does not matter.
  } finally {
    delete env[POOL_SIZE_ENV];
  }
  return { applied: true, size: GATEWAY_THREAD_POOL_SIZE };
}

/**
 * How many libuv pool threads this process runs, from the thread names in
 * /proc (Linux only; null elsewhere or when /proc cannot be read). Lets the
 * boot log show the size that actually took effect.
 */
export function countLibuvWorkerThreads(taskDir = "/proc/self/task"): number | null {
  try {
    let count = 0;
    for (const task of fs.readdirSync(taskDir)) {
      try {
        if (fs.readFileSync(`${taskDir}/${task}/comm`, "utf8").trim() === "libuv-worker") {
          count += 1;
        }
      } catch {
        // A thread that ended between the listing and the read.
      }
    }
    return count;
  } catch {
    return null;
  }
}

/**
 * The size this process asked for, kept on a process-wide slot so the gateway
 * server's startup log can report it: the entry sizes the pool long before the
 * server's logger exists, and any `gateway` subcommand (`gateway call … --json`)
 * must print nothing it did not print before.
 */
const SIZING_KEY = Symbol.for("player-one.bootstrap.gateway-thread-pool.asked");

function recordSizing(size: number): void {
  (globalThis as Record<symbol, unknown>)[SIZING_KEY] = size;
}

/** The size this process's entry asked for, or null when it left the pool alone. */
export function recordedGatewayThreadPoolSize(): number | null {
  const size = (globalThis as Record<symbol, unknown>)[SIZING_KEY];
  return typeof size === "number" ? size : null;
}

/** For tests: forget a recorded sizing. */
export function resetGatewayThreadPoolRecordForTests(): void {
  delete (globalThis as Record<symbol, unknown>)[SIZING_KEY];
}

/**
 * The gateway server's startup line for the pool, through the server's own
 * logger: nothing when the entry left the pool alone (an operator's value, or
 * not a gateway process), otherwise the size asked for and the count running.
 */
export function logRecordedGatewayThreadPool(
  log: { info: (line: string) => void; warn: (line: string) => void },
  asked: number | null = recordedGatewayThreadPoolSize(),
  workers: number | null = countLibuvWorkerThreads(),
): void {
  if (asked === null) {
    return;
  }
  logGatewayThreadPool(asked, workers, log);
}

/**
 * The boot line that shows whether the size took effect: the worker count read
 * back from the running threads beside the size asked for. A different count
 * means something used the pool before it was sized, and warns.
 */
export function logGatewayThreadPool(
  asked: number,
  workers: number | null,
  log: { info: (line: string) => void; warn: (line: string) => void },
): void {
  if (workers === null) {
    log.info(`file thread pool: asked for ${asked} workers; the running count is unknown on this platform`);
    return;
  }
  if (workers !== asked) {
    log.warn(
      `file thread pool: ${workers} workers running, but ${asked} were asked for; something used the pool before it was sized`,
    );
    return;
  }
  log.info(`file thread pool: ${workers} workers (asked for ${asked})`);
}

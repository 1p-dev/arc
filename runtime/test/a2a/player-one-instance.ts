/**
 * Two isolated Player One instances in one test.
 *
 * A2A sharing is two runtimes talking to each other, so every scenario in
 * `private-repo/1p/plans/a2a-agent-sharing/sections/07-validation.md` needs a pair that
 * shares nothing: its own state dir, its own config home, its own workspaces
 * root, its own auth. This composes the three pieces that make one:
 * [instance-roots](instance-roots.ts) decides where it keeps things and what it
 * is told, [instance-process](instance-process.ts) starts and stops it, and
 * [instance-clients](instance-clients.ts) talks to it. See
 * [README](README.md) for the decisions behind them.
 *
 * ## Why a child process per instance
 *
 * The canon resolver reads the environment at call time
 * (`resolvePlayerOneStateDir(env = process.env)`), and the config, session and agent
 * stores behind it are module-level singletons. Two gateways in ONE Node
 * process therefore resolve ONE state dir however carefully the test stages the
 * environment, so `createGatewaySuiteHarness` and the other in-process helpers
 * in `src/gateway/test-helpers.server.ts` can give a suite a gateway but cannot
 * give it two independent ones. A process boundary is the only thing that makes
 * the two environments actually separate.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { GatewayClient } from "../../src/gateway/client.js";
import { connectOperatorClient, requestOnReusedClient } from "./instance-clients.js";
import {
  type GatewayChild,
  START_TIMEOUT_MS,
  describeChild,
  getFreePort,
  spawnGateway,
  stopGateway,
} from "./instance-process.js";
import { type InstanceBootMode, type InstanceEnv, createInstanceRoots, writeInstanceConfig } from "./instance-roots.js";

export { markModelNewsSeen, tryConnectWithToken, waitForProvisionedAgent } from "./instance-clients.js";

export type PlayerOneInstanceOptions = {
  /** Short label; it names the temp home and the device identity files. */
  name: string;
  /**
   * `"minimal"` (the default) skips about forty side systems and boots in
   * seconds; its session store is in memory. `"full"` is the real boot with a
   * real `sessions.db`, and costs a great deal more time -- see
   * `instance-roots.ts`. Take it only when the assertion needs it.
   */
  boot?: InstanceBootMode;
  /**
   * Extra environment for the child, applied last. A function receives the
   * instance's own port and URLs, which is how a test sets
   * `PLAYER_ONE_GATEWAY_PUBLIC_URL` to the address this instance is about to listen
   * on without paying a second boot to learn it.
   */
  env?: InstanceEnv;
  /**
   * Extra top-level keys for the instance's config file, written beside the
   * fixture's own before the first boot. For what no RPC can set up without a
   * restart or a real machine: an agent registered as sandboxed, for one. The
   * fixture's own keys (`gateway`, `hooks`, `logging`) win.
   *
   * A function receives where THIS instance keeps its workspaces, which is the
   * only honest way to write an agent's `workspace` path: boot registers an
   * agent's own workspace row only for a config entry that names one, and the
   * root is a fresh temp directory nobody can know beforehand.
   */
  config?: Record<string, unknown> | ((roots: { workspacesDir: string }) => Record<string, unknown>);
  startTimeoutMs?: number;
};

export type PlayerOneInstance = {
  name: string;
  port: number;
  wsUrl: string;
  httpUrl: string;
  /** The shared-token auth this instance accepts, and no other instance does. */
  gatewayToken: string;
  /** The per-instance token on `POST /hooks/*`. */
  hookToken: string;
  /** The child's environment: what the canon resolver was asked about. */
  env: NodeJS.ProcessEnv;
  homeDir: string;
  /** This instance's own gateway log, off the shared `/tmp/player-one` one. */
  logPath: string;
  stateDir: string;
  configHome: string;
  configPath: string;
  workspacesDir: string;
  child: GatewayChild;
  stdout: string[];
  stderr: string[];
  /** A fresh operator client bound to a device identity under THIS instance's home. */
  connect: (label?: string) => Promise<GatewayClient>;
  /**
   * One lazily connected operator client, reused across calls, and replaced
   * once when its socket is down (see `requestOnReusedClient`).
   */
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  /**
   * Stop the gateway and bring it back on the same home, port, config and
   * token. Files under the state dir and the config home survive; the clients
   * do not, and `rpc` reconnects on its next call. The SESSION STORE does not
   * survive either -- see `instance-roots.ts` on `VITEST` and `":memory:"`.
   */
  restart: (options?: { startTimeoutMs?: number }) => Promise<void>;
  /** `keepHome` leaves the temp roots on disk, which is what a restart needs. */
  stop: (options?: { keepHome?: boolean }) => Promise<void>;
};

/**
 * Boot one instance and wait for it to be ready to serve.
 *
 * Every root it is given is a fresh temp directory, so nothing it writes can
 * reach another instance, the developer's home, or the shared checkout.
 */
export async function startPlayerOneInstance(options: PlayerOneInstanceOptions): Promise<PlayerOneInstance> {
  const { name } = options;
  const port = await getFreePort();
  const gatewayToken = `gateway-${name}-${randomUUID()}`;
  const hookToken = `hook-${name}-${randomUUID()}`;
  const roots = await createInstanceRoots({ name, port, boot: options.boot, extraEnv: options.env });
  const extraConfig =
    typeof options.config === "function" ? options.config({ workspacesDir: roots.workspacesDir }) : options.config;
  await writeInstanceConfig({ roots, port, gatewayToken, hookToken, extra: extraConfig });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  let child: GatewayChild;
  try {
    child = await spawnGateway({ name, port, env: roots.env, stdout, stderr, startTimeoutMs });
  } catch (error) {
    await fs.rm(roots.homeDir, { recursive: true, force: true });
    throw error;
  }

  const clients: GatewayClient[] = [];
  let shared: GatewayClient | undefined;
  const target = { name, wsUrl: `ws://127.0.0.1:${port}`, homeDir: roots.homeDir };

  const connect = async (label = "operator"): Promise<GatewayClient> => {
    let client: GatewayClient;
    try {
      client = await connectOperatorClient({ target, token: gatewayToken, label });
    } catch (error) {
      // A connect failure is almost always the gateway saying why in its own
      // log, and a bare "timeout connecting" sends the reader looking in the
      // wrong process.
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\n${describeChild({ stdout, stderr })}`,
        {
          cause: error,
        },
      );
    }
    clients.push(client);
    return client;
  };

  const instance: PlayerOneInstance = {
    name,
    port,
    wsUrl: target.wsUrl,
    httpUrl: `http://127.0.0.1:${port}`,
    gatewayToken,
    hookToken,
    env: roots.env,
    homeDir: roots.homeDir,
    logPath: roots.logPath,
    stateDir: roots.stateDir,
    configHome: roots.configHome,
    configPath: roots.configPath,
    workspacesDir: roots.workspacesDir,
    child,
    stdout,
    stderr,
    connect,
    rpc: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
      await requestOnReusedClient<T>({
        client: async () => (shared ??= await connect("rpc")),
        forget: (dead) => {
          if (shared === dead) {
            shared = undefined;
          }
        },
        method,
        params,
      }),
    restart: async (restartOptions) => {
      await instance.stop({ keepHome: true });
      instance.child = await spawnGateway({
        name,
        port,
        env: roots.env,
        stdout,
        stderr,
        startTimeoutMs: restartOptions?.startTimeoutMs ?? startTimeoutMs,
      });
    },
    stop: async (stopOptions) => {
      // Wait for each client's socket to actually close before the gateway
      // dies. `client.stop()` alone returns while the socket is still open, and
      // the RST from the killed server then lands on a `ws` instance that has
      // already dropped its error handler -- an uncaught `read ECONNRESET` that
      // takes the whole test process down, seen on the first restart written.
      await Promise.allSettled(clients.map(async (client) => client.stopAndWait()));
      clients.length = 0;
      shared = undefined;
      await stopGateway(instance.child, port);
      if (!stopOptions?.keepHome) {
        await fs.rm(roots.homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    },
  };
  return instance;
}

export type PlayerOneInstances = {
  instances: PlayerOneInstance[];
  /** Stops every instance even when one throws, then rethrows the first rejection. */
  stop: (options?: { keepHome?: boolean }) => Promise<void>;
};

/**
 * Any number of instances, booted at the same time because each spends most of
 * its start transpiling and they do not contend. Each takes its own full
 * options, so a mesh can give every member its own harness port and public URL.
 *
 * allSettled, not all: `Promise.all` rejects on the first failure and abandons
 * the other starts, so a set that half-boots leaves gateways and temp homes
 * behind. Whichever came up is stopped before the first failure is reported.
 */
export async function startPlayerOneInstances(options: PlayerOneInstanceOptions[]): Promise<PlayerOneInstances> {
  const started = await Promise.allSettled(options.map(async (one) => await startPlayerOneInstance(one)));
  const failed = started.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    await Promise.allSettled(
      started.map(async (result) => (result.status === "fulfilled" ? await result.value.stop() : undefined)),
    );
    throw failed.reason;
  }
  const instances = started.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  return {
    instances,
    stop: async (stopOptions) => {
      const results = await Promise.allSettled(instances.map(async (instance) => await instance.stop(stopOptions)));
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected?.status === "rejected") {
        throw rejected.reason;
      }
    },
  };
}

export type PlayerOneInstancePair = {
  alpha: PlayerOneInstance;
  beta: PlayerOneInstance;
  stop: () => Promise<void>;
};

/**
 * Two instances, booted at the same time: `startPlayerOneInstances` with two
 * entries, so there is one implementation of the boot-them-all rule.
 *
 * `stop` stops both even if one throws, so a failed assertion cannot leave a
 * gateway running.
 */
export async function startPlayerOneInstancePair(options?: {
  names?: [string, string];
  boot?: InstanceBootMode;
  env?: InstanceEnv;
  startTimeoutMs?: number;
}): Promise<PlayerOneInstancePair> {
  const [alphaName, betaName] = options?.names ?? ["alpha", "beta"];
  const pair = await startPlayerOneInstances(
    [alphaName, betaName].map((name) => ({
      name,
      boot: options?.boot,
      env: options?.env,
      startTimeoutMs: options?.startTimeoutMs,
    })),
  );
  const [alpha, beta] = pair.instances;
  if (!alpha || !beta) {
    await pair.stop();
    throw new Error("startPlayerOneInstancePair: two instances were asked for and fewer came back");
  }
  return { alpha, beta, stop: async () => await pair.stop() };
}

/**
 * Two isolated Easy instances in one test.
 *
 * A2A sharing is two runtimes talking to each other, so every scenario in
 * `planning/a2a-agent-sharing/sections/07-validation.md` needs a pair that
 * shares nothing: its own state dir, its own config home, its own workspaces
 * root, its own auth. This is the foundation those scenarios boot on.
 *
 * ## Why a child process per instance
 *
 * The canon resolver reads the environment at call time
 * (`resolveEasyStateDir(env = process.env)`), and the config, session store and
 * agent registry behind it are module-level singletons. Two gateways in ONE
 * Node process therefore resolve ONE state dir however carefully the test
 * stages the environment, so `createGatewaySuiteHarness` and the other
 * in-process helpers in `src/gateway/test-helpers.server.ts` can give a suite a
 * gateway but cannot give it two independent ones. A process boundary is the
 * only thing that makes the two environments actually separate.
 *
 * ## Why from source rather than `dist/`
 *
 * `test/helpers/gateway-e2e-harness.ts` spawns `dist/index.js`. In a lane
 * worktree `runtime/dist` is a SYMLINK into the shared checkout, so that child
 * runs whatever the shared tree last built -- not this branch. A harness whose
 * whole purpose is to exercise unmerged A2A code cannot boot someone else's
 * build, so this one runs `src/index.ts` through `tsx`, which the runtime
 * already depends on and its own build scripts already use. It costs about 35
 * seconds of transpile per instance on a warm cache and needs no build.
 *
 * ## Paths come from the canon, never from this file
 *
 * The fixture sets the roots (`EASY_HOME`, `EASY_STATE_DIR`) and then ASKS
 * `src/canon/paths.ts` where the config file, config home and workspaces root
 * of that instance are. The child answers the same question with the same code,
 * so the two cannot drift, and a test can assert on a path without spelling one.
 * The split between the state dir and the config home is deliberate: it is the
 * k8s shape (`/data/state` beside `~/.openclaw`), and a harness that let them
 * coincide would prove isolation only on the layout where the difference does
 * not show.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveEasyConfigHome,
  resolveEasyConfigPath,
  resolveEasyStateDir,
  resolveEasyWorkspacesDir,
} from "../../src/canon/paths.js";
import { GatewayClient } from "../../src/gateway/client.js";
import { connectGatewayClient } from "../../src/gateway/test-helpers.e2e.js";
import { loadOrCreateDeviceIdentity } from "../../src/infra/device-identity.js";
import { sleep } from "../../src/utils.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../src/utils/message-channel.js";

const runtimeRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");

const START_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 5_000;
const PORT_POLL_MS = 100;

export type EasyInstanceOptions = {
  /** Short label; it names the temp home and the device identity files. */
  name: string;
  /** Extra environment for the child, applied last. */
  env?: Record<string, string>;
  startTimeoutMs?: number;
};

export type EasyInstance = {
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
  /** This instance's own gateway log, off the shared `/tmp/easy` one. */
  logPath: string;
  stateDir: string;
  configHome: string;
  configPath: string;
  workspacesDir: string;
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
  stderr: string[];
  /** A fresh operator client bound to a device identity under THIS instance's home. */
  connect: (label?: string) => Promise<GatewayClient>;
  /** One lazily connected operator client, reused across calls. */
  rpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  stop: () => Promise<void>;
};

/** Every instance this process started, so a crash cannot leave a gateway behind. */
const live = new Set<EasyInstance>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const instance of live) {
      if (instance.child.exitCode === null && !instance.child.killed) {
        try {
          instance.child.kill("SIGKILL");
        } catch {
          // The process is already gone; nothing to clean up.
        }
      }
    }
  });
}

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("failed to bind an ephemeral port");
  }
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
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

function describeChild(instance: { stdout: string[]; stderr: string[] }): string {
  return `--- stdout ---\n${instance.stdout.join("")}\n--- stderr ---\n${instance.stderr.join("")}`;
}

/**
 * Boot one instance and wait for it to listen.
 *
 * Every root it is given is a fresh temp directory, so nothing it writes can
 * reach another instance, the developer's home, or the shared checkout.
 */
export async function startEasyInstance(options: EasyInstanceOptions): Promise<EasyInstance> {
  installExitHook();
  const { name } = options;
  const port = await getFreePort();
  const gatewayToken = `gateway-${name}-${randomUUID()}`;
  const hookToken = `hook-${name}-${randomUUID()}`;
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), `easy-a2a-${name}-`));
  const stateDir = path.join(homeDir, "state");
  const tmpDir = path.join(homeDir, "tmp");

  // The child's environment first, because the canon answers about IT.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.EASY_CONFIG_PATH;
  delete env.OPENCLAW_CONFIG_PATH;
  Object.assign(env, {
    HOME: homeDir,
    EASY_HOME: homeDir,
    EASY_STATE_DIR: stateDir,
    // Anything reaching for a temp dir gets this instance's own. It does NOT
    // move the gateway log: `infra/tmp-easy-dir.ts` hardcodes `/tmp/easy` on
    // POSIX and never reads TMPDIR, so the log is pinned in the config below.
    TMPDIR: tmpDir,
    EASY_GATEWAY_TOKEN: "",
    EASY_GATEWAY_PASSWORD: "",
    EASY_SKIP_CHANNELS: "1",
    EASY_SKIP_PROVIDERS: "1",
    EASY_SKIP_GMAIL_WATCHER: "1",
    EASY_SKIP_CRON: "1",
    EASY_SKIP_BROWSER_CONTROL_SERVER: "1",
    EASY_SKIP_CANVAS_HOST: "1",
    EASY_TEST_MINIMAL_GATEWAY: "1",
    VITEST: "1",
    ...options.env,
  });

  const logPath = path.join(homeDir, "gateway.log");
  const configHome = resolveEasyConfigHome(env);
  const configPath = resolveEasyConfigPath(env);
  const workspacesDir = resolveEasyWorkspacesDir(env);
  const resolvedStateDir = resolveEasyStateDir(env);

  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.mkdir(configHome, { recursive: true });
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        gateway: {
          port,
          auth: { mode: "token", token: gatewayToken },
          controlUi: { enabled: false },
        },
        hooks: { enabled: true, token: hookToken, path: "/hooks" },
        // Without this every instance writes to the one `/tmp/easy/openclaw-<date>.log`,
        // shared with every other test and agent on the box.
        logging: { file: logPath },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const stdout: string[] = [];
  const stderr: string[] = [];
  let child: ChildProcessWithoutNullStreams | null = null;

  try {
    child = spawn(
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
      { cwd: runtimeRoot, env, stdio: ["ignore", "pipe", "pipe"] },
    ) as ChildProcessWithoutNullStreams;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => stdout.push(chunk));
    child.stderr.on("data", (chunk: string) => stderr.push(chunk));

    const deadline = Date.now() + (options.startTimeoutMs ?? START_TIMEOUT_MS);
    let listening = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `instance "${name}" exited before listening (code=${String(child.exitCode)} signal=${String(child.signalCode)})\n${describeChild({ stdout, stderr })}`,
        );
      }
      if (await isPortOpen(port)) {
        listening = true;
        break;
      }
      await sleep(PORT_POLL_MS);
    }
    if (!listening) {
      throw new Error(`instance "${name}" did not listen on ${port} in time\n${describeChild({ stdout, stderr })}`);
    }
  } catch (error) {
    if (child && child.exitCode === null && !child.killed) {
      child.kill("SIGKILL");
    }
    await fs.rm(homeDir, { recursive: true, force: true });
    throw error;
  }

  const clients: GatewayClient[] = [];
  let shared: GatewayClient | undefined;

  const connect = async (label = "operator"): Promise<GatewayClient> => {
    // The device identity lives under THIS instance's home. `connectGatewayClient`
    // otherwise derives one path from the TEST process's environment, and both
    // instances would then be talked to by the same device.
    const deviceIdentity = loadOrCreateDeviceIdentity(path.join(homeDir, `client-${label}.json`));
    const client = await connectGatewayClient({
      url: `ws://127.0.0.1:${port}`,
      token: gatewayToken,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      clientDisplayName: `${name}-${label}`,
      clientVersion: "1.0.0",
      platform: "test",
      mode: GATEWAY_CLIENT_MODES.CLI,
      role: "operator",
      deviceIdentity,
      timeoutMessage: `timeout connecting ${label} to instance "${name}"`,
    });
    clients.push(client);
    return client;
  };

  const instance: EasyInstance = {
    name,
    port,
    wsUrl: `ws://127.0.0.1:${port}`,
    httpUrl: `http://127.0.0.1:${port}`,
    gatewayToken,
    hookToken,
    env,
    homeDir,
    logPath,
    stateDir: resolvedStateDir,
    configHome,
    configPath,
    workspacesDir,
    child,
    stdout,
    stderr,
    connect,
    rpc: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      shared ??= await connect("rpc");
      return await shared.request<T>(method, params);
    },
    stop: async () => {
      live.delete(instance);
      for (const client of clients) {
        client.stop();
      }
      clients.length = 0;
      shared = undefined;
      const process_ = instance.child;
      if (process_.exitCode === null && !process_.killed) {
        process_.kill("SIGTERM");
      }
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => {
          if (process_.exitCode !== null) {
            resolve(true);
            return;
          }
          process_.once("exit", () => resolve(true));
        }),
        sleep(STOP_TIMEOUT_MS).then(() => false),
      ]);
      if (!exited && process_.exitCode === null && !process_.killed) {
        process_.kill("SIGKILL");
      }
      await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
  live.add(instance);
  return instance;
}

export type EasyInstancePair = {
  alpha: EasyInstance;
  beta: EasyInstance;
  stop: () => Promise<void>;
};

/**
 * Two instances, booted at the same time because each spends most of its start
 * transpiling and they do not contend.
 *
 * `stop` is safe to call from `afterAll` more than once and stops both even if
 * one throws, so a failed assertion cannot leave a gateway running.
 */
export async function startEasyInstancePair(options?: {
  names?: [string, string];
  env?: Record<string, string>;
  startTimeoutMs?: number;
}): Promise<EasyInstancePair> {
  const [alphaName, betaName] = options?.names ?? ["alpha", "beta"];
  // allSettled, not all: `Promise.all` rejects on the first failure and abandons
  // the other start, so a pair that half-boots leaves a gateway and a temp home
  // behind. Stop whichever one came up before reporting the one that did not.
  const started = await Promise.allSettled(
    [alphaName, betaName].map(async (name) =>
      startEasyInstance({ name, env: options?.env, startTimeoutMs: options?.startTimeoutMs }),
    ),
  );
  const failed = started.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") {
    await Promise.allSettled(
      started.map(async (result) => (result.status === "fulfilled" ? await result.value.stop() : undefined)),
    );
    throw failed.reason;
  }
  const [alpha, beta] = started.map((result) => (result as PromiseFulfilledResult<EasyInstance>).value);
  return {
    alpha,
    beta,
    stop: async () => {
      const results = await Promise.allSettled([alpha.stop(), beta.stop()]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") {
        throw failed.reason;
      }
    },
  };
}

/**
 * Try to open an operator connection with an arbitrary token, and say what
 * happened.
 *
 * It exists so a test can prove an instance REFUSES the other one's token
 * without leaking a client: `connectGatewayClient` rejects its promise on the
 * close but never hands the caller the client it built, so a refused connect
 * has nothing left to stop. This one owns the client and always stops it.
 */
export async function tryConnectWithToken(
  instance: EasyInstance,
  token: string,
  label = "cross-auth",
): Promise<{ accepted: boolean; reason?: string }> {
  type Outcome = { accepted: boolean; reason?: string };
  let settled = false;
  let resolveOnce: (value: Outcome) => void = () => {};
  const outcome = new Promise<Outcome>((resolve) => {
    resolveOnce = resolve;
  });
  const settle = (value: Outcome) => {
    if (settled) {
      return;
    }
    settled = true;
    resolveOnce(value);
  };

  const deviceIdentity = loadOrCreateDeviceIdentity(path.join(instance.homeDir, `client-${label}.json`));
  const client = new GatewayClient({
    url: instance.wsUrl,
    token,
    connectDelayMs: 0,
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    clientDisplayName: `${instance.name}-${label}`,
    clientVersion: "1.0.0",
    platform: "test",
    mode: GATEWAY_CLIENT_MODES.CLI,
    role: "operator",
    deviceIdentity,
    onHelloOk: () => settle({ accepted: true }),
    onConnectError: (error: unknown) => settle({ accepted: false, reason: String(error) }),
    onClose: (code: number, reason: string) => settle({ accepted: false, reason: `closed ${code}: ${reason}` }),
  });
  const timer = setTimeout(() => settle({ accepted: false, reason: "timeout" }), 10_000);
  timer.unref();
  try {
    client.start();
    return await outcome;
  } finally {
    clearTimeout(timer);
    client.stop();
  }
}

/**
 * Single full-boot Player One instance plus a local fake Anthropic OAuth server,
 * held up for Playwright (`ui/e2e/account-pools.spec.ts`) to drive.
 *
 * Reuses `startPlayerOneInstance({ boot: "full" })` from the A2A test fixture
 * (`runtime/test/a2a/player-one-instance.ts`) and follows the same descriptor
 * + stdout-ready contract as `runtime/test/a2a/pairing-ui-journey.harness.ts`.
 *
 *   node runtime/node_modules/tsx/dist/cli.mjs \
 *     runtime/test/account-pools/account-pools-ui.harness.ts /tmp/pools.json
 *
 * Hold the shared `test-runner` lock while this runs.
 */

import { writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "../a2a/player-one-instance.js";
import { startFakeAnthropicOAuthServer, type FakeAnthropicOAuthServer } from "./fake-anthropic-oauth-server.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const PROVISIONED_AGENT_ID = "general";

const here = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(here, "fake-anthropic-oauth.preload.mjs");

export type AccountPoolsHarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  /** Shared gateway token for minting one browser bootstrap token. */
  gatewayToken: string;
  logPath: string;
  fakeOAuthUrl: string;
  /** Loopback bridge exposing real gateway RPC reads (`GET /pools`, `GET /onboard-status`) and a short list of set-up writes and one read (`POST /rpc`). */
  controlUrl: string;
  g1PoolId: string;
};

/** The gateway calls `POST /rpc` on the control server will make (set-up writes, and one read of a chat's row); anything else is refused. */
const CONTROL_RPC_ALLOWLIST: ReadonlySet<string> = new Set([
  "sessions.create",
  "sessions.list",
  "pools.assignProject",
  "pools.assignAgent",
  "permission.request.list",
  "permission.request.resolve",
]);

async function startControlServer(instance: PlayerOneInstance): Promise<{
  baseUrl: string;
  stop: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, payload: unknown) => {
        const body = JSON.stringify(payload);
        res.writeHead(status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        });
        res.end(body);
      };
      try {
        if (req.method === "GET" && url.pathname === "/pools") {
          const data = await instance.rpc("pools.list", {});
          send(200, data);
          return;
        }
        if (req.method === "GET" && url.pathname === "/onboard-status") {
          const data = await instance.rpc("onboard.status", {});
          send(200, data);
          return;
        }
        if (req.method === "POST" && url.pathname === "/projects") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { name?: string };
          const data = await instance.rpc("project.create", { name: body.name ?? "Test Project" });
          send(200, data);
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/projects/")) {
          const projectId = decodeURIComponent(url.pathname.slice("/projects/".length));
          const data = await instance.rpc("project.get", { projectId });
          send(200, data);
          return;
        }
        if (req.method === "POST" && url.pathname === "/routing-test") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            context?: Record<string, unknown>;
          };
          const data = await instance.rpc("routing.test", { context: body.context ?? {} });
          send(200, data);
          return;
        }
        if (req.method === "POST" && url.pathname === "/rpc") {
          // A few writes a spec needs to set a scene (a chat in a project, a project's allowed pools), and no others.
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            method?: string;
            params?: Record<string, unknown>;
          };
          if (!body.method || !CONTROL_RPC_ALLOWLIST.has(body.method)) {
            send(403, { error: "method_not_allowed" });
            return;
          }
          const data = await instance.rpc(body.method, body.params ?? {});
          send(200, data);
          return;
        }
        if (req.method === "POST" && url.pathname === "/restart") {
          await instance.restart();
          send(200, { ok: true });
          return;
        }
        send(404, { error: "not_found" });
      } catch (err) {
        send(500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Give the instance a local keyless provider so `OnboardingGate` lets the
 * browser reach `/admin/accounts` and `PoolHeaderStrip` renders G1 beside Default.
 * Same pattern as `pairing-ui-journey.harness.ts`: nothing dials the endpoint.
 */
async function giveLocalProvider(instance: PlayerOneInstance): Promise<void> {
  const snapshot = await instance.rpc<{ hash?: string }>("config.get", {});
  await instance.rpc("config.patch", {
    raw: JSON.stringify({
      models: {
        providers: {
          ollama: { baseUrl: "http://127.0.0.1:11434", models: [{ id: "test-local", name: "Test local" }] },
        },
      },
    }),
    baseHash: snapshot.hash,
    acknowledged_skills_loaded: true,
  });
  const after = await instance.rpc<{ hasCredentials?: boolean }>("onboard.status", {});
  if (after.hasCredentials !== true) {
    throw new Error(`${instance.name} still reports no credentials, so the UI will sit on the onboarding gate`);
  }
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: account-pools-ui.harness.ts <descriptor.json>");
  }

  let instance: PlayerOneInstance | undefined;
  let fakeOAuth: FakeAnthropicOAuthServer | undefined;
  let control: { baseUrl: string; stop: () => Promise<void> } | undefined;
  let stopping = false;

  const stopAll = async () => {
    await Promise.allSettled([
      control ? control.stop() : Promise.resolve(),
      instance ? instance.stop() : Promise.resolve(),
      fakeOAuth ? fakeOAuth.stop() : Promise.resolve(),
    ]);
  };

  const handleSignal = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`account-pools-ui-harness stopping on ${signal}\n`);
    if (!instance) {
      process.stdout.write("account-pools-ui-harness: boot still running; stopping as soon as it settles\n");
      return;
    }
    await stopAll();
    process.exit(0);
  };

  process.on("SIGINT", () => void handleSignal("SIGINT"));
  process.on("SIGTERM", () => void handleSignal("SIGTERM"));

  fakeOAuth = await startFakeAnthropicOAuthServer();
  const preloadImportFlag = `--import=${pathToFileURL(PRELOAD_PATH).href}`;
  const inheritedNodeOptions = process.env.NODE_OPTIONS?.trim();
  const nodeOptions = inheritedNodeOptions ? `${inheritedNodeOptions} ${preloadImportFlag}` : preloadImportFlag;

  try {
    instance = await startPlayerOneInstance({
      name: "account-pools",
      boot: "full",
      startTimeoutMs: START_TIMEOUT_MS,
      env: ({ httpUrl }) => ({
        PLAYER_ONE_NO_RESPAWN: "1",
        PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
        NODE_OPTIONS: nodeOptions,
        PLAYER_ONE_TEST_FAKE_ANTHROPIC_OAUTH_BASE_URL: fakeOAuth.baseUrl,
      }),
      // Register `main` explicitly with the real `main` tool group (which owns
      // `routing` via `TOOLS_MODELS_ROUTING`) alongside the provisioned agents
      // so `sessions.create({ agentId: "main" })` and `POST /tools/invoke` on
      // `routing` work without relying on default-id fallback.
      config: {
        agents: {
          list: [{ id: "main", default: true, name: "Main", tools: resolveTools("main") }],
        },
      },
    });

    if (stopping) {
      await stopAll();
      process.exit(0);
    }

    await waitForProvisionedAgent(instance, { agentId: PROVISIONED_AGENT_ID });
    await giveLocalProvider(instance);

    const created = await instance.rpc<{ pool: { id: string; name: string } }>("pools.create", {
      name: "G1",
      accountOrder: [],
    });
    const g1PoolId = created.pool.id;
    control = await startControlServer(instance);

    const descriptor: AccountPoolsHarnessDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      logPath: instance.logPath,
      fakeOAuthUrl: fakeOAuth.baseUrl,
      controlUrl: control.baseUrl,
      g1PoolId,
    };
    await writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`account-pools-ui-harness ready ${descriptorPath}\n`);

    if (stopping) {
      await stopAll();
      process.exit(0);
    }
    setInterval(() => {}, 1 << 30);
  } catch (error) {
    await stopAll();
    throw error;
  }
}

await main();

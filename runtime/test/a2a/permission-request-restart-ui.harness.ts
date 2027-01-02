/**
 * One full-boot Player One instance with the loopback scripted harness model,
 * one non-default pool ("G1"), and one project ("Example Org") with a chat inside
 * that project, held up for Playwright (`ui/e2e/permission-request-pool-assign.spec.ts`).
 *
 * Follows `turn-on-card-ui.harness.ts` and adds a loopback control server with
 * `POST /restart` so the spec can restart the real gateway mid-request against
 * the same state directory, then reload Chromium and click the real Approve button.
 *
 *   node runtime/node_modules/tsx/dist/cli.mjs \
 *     runtime/test/a2a/permission-request-restart-ui.harness.ts /tmp/perm-restart.json
 */

import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import {
  HARNESS_RESPONSES_MODEL,
  reserveHarnessProvider,
  routeDefaultToHarness,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import {
  markModelNewsSeen,
  startPlayerOneInstance,
  waitForProvisionedAgent,
  type PlayerOneInstance,
} from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;

export type PermissionRestartHarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  logPath: string;
  sessionKey: string;
  projectId: string;
  projectName: string;
  g1PoolId: string;
};

const CONTROL_RPC_ALLOWLIST: ReadonlySet<string> = new Set(["permission.request.list", "permission.request.resolve"]);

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

async function startControlServer(
  instance: PlayerOneInstance,
  projectId: string,
): Promise<{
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
        if (req.method === "GET" && url.pathname === "/project") {
          const data = await instance.rpc("project.get", { projectId });
          send(200, data);
          return;
        }
        if (req.method === "POST" && url.pathname === "/rpc") {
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
          await waitForResponsiveInstance(instance);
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

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: permission-request-restart-ui.harness.ts <descriptor.json>");
  }

  let instance: PlayerOneInstance | undefined;
  let control: { baseUrl: string; stop: () => Promise<void> } | undefined;
  let stopping = false;

  const stopAll = async () => {
    await Promise.allSettled([
      control ? control.stop() : Promise.resolve(),
      instance ? instance.stop() : Promise.resolve(),
    ]);
  };

  const handleSignal = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`permission-request-restart-ui-harness stopping on ${signal}\n`);
    if (!instance) {
      process.stdout.write(
        "permission-request-restart-ui-harness: boot still running; stopping as soon as it settles\n",
      );
      return;
    }
    await stopAll();
    process.exit(0);
  };

  process.on("SIGINT", () => void handleSignal("SIGINT"));
  process.on("SIGTERM", () => void handleSignal("SIGTERM"));

  const harness = await reserveHarnessProvider();
  instance = await startPlayerOneInstance({
    name: "perm-restart",
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      ...harness.env,
    }),
    // Register `main` explicitly with the real `main` tool group (which owns
    // `routing` via `TOOLS_MODELS_ROUTING`) so a real inside operator chat turn
    // can load and call `routing(action="assign_pool", scope="project")`.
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

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await markModelNewsSeen(instance);
    await waitForResponsiveInstance(instance);
    await giveLocalProvider(instance);
    await routeDefaultToHarness(instance);

    const createdPool = await instance.rpc<{ pool: { id: string; name: string } }>("pools.create", {
      name: "G1",
      accountOrder: [],
    });
    const g1PoolId = createdPool.pool.id;

    const createdProject = await instance.rpc<{ project: { id: string; name: string } }>("project.create", {
      name: "Example Org",
    });
    const projectId = createdProject.project.id;
    const projectName = createdProject.project.name;

    const createdSession = await instance.rpc<{ key: string }>("sessions.create", {
      agentId: "main",
      projectId,
    });
    const sessionKey = createdSession.key;
    const patched = await instance.rpc<{ resolved?: { modelProvider?: string; model?: string } }>("sessions.patch", {
      key: sessionKey,
      model: HARNESS_RESPONSES_MODEL,
    });
    const [expectedProvider, expectedModel] = HARNESS_RESPONSES_MODEL.split("/");
    if (patched.resolved?.modelProvider !== expectedProvider || patched.resolved?.model !== expectedModel) {
      throw new Error(
        `sessions.patch did not resolve ${HARNESS_RESPONSES_MODEL}: got ${JSON.stringify(patched.resolved)}`,
      );
    }

    control = await startControlServer(instance, projectId);

    const descriptor: PermissionRestartHarnessDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      controlUrl: control.baseUrl,
      logPath: instance.logPath,
      sessionKey,
      projectId,
      projectName,
      g1PoolId,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`permission-request-restart-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await stopAll();
    throw error;
  }

  if (stopping) {
    await stopAll();
    process.exit(0);
  }
  setInterval(() => {}, 1 << 30);
}

await main();

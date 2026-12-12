/**
 * Full-boot isolated instance + loopback fake CLIProxyAPI router held up for
 * Playwright (`ui/e2e/cliproxy-replace-confirm.spec.ts`, T-1212).
 *
 * No real credentials and no outbound provider calls:
 * - CLIProxyAPI calls go solely to the loopback fake router in this process,
 *   which records every Authorization header it receives so Playwright can
 *   verify which client key goes out on the wire before and after replace.
 * - One inert fake `openai` key is seeded so OnboardingGate stays open.
 */

import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import { reserveHarnessProvider, routeDefaultToHarness, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const SEED_KEY = "inert-test-key-seed"; // secret-scan-ok: inert fixture
const KEY_ONE = "cpa-e2e-fake-key-one-1111"; // secret-scan-ok: synthetic test fixture
const KEY_TWO = "cpa-e2e-fake-key-two-2222"; // secret-scan-ok: synthetic test fixture
const KEY_B = "cpa-e2e-fake-key-b-3333"; // secret-scan-ok: synthetic test fixture

export type CliProxyReplaceHarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  fakeRouterUrl: string;
  fakeRouterBUrl: string;
  controlUrl: string;
  keyOne: string;
  keyTwo: string;
  keyB: string;
  sessionKey: string;
  logPath: string;
};

type RecordedRequest = {
  method: string;
  url: string;
  auth: string | null;
  status: number;
};

async function startFakeRouterServer(acceptedKeys: readonly string[]): Promise<{
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const accepted = new Set(acceptedKeys);
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/__test__/requests" && req.method === "GET") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ requests }));
      return;
    }
    if (url === "/__test__/requests" && req.method === "DELETE") {
      requests.length = 0;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : null;
    const xApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : null;
    const xGoogKey = typeof req.headers["x-goog-api-key"] === "string" ? req.headers["x-goog-api-key"] : null;
    const token =
      (authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined) ??
      xApiKey ??
      xGoogKey ??
      undefined; // secret-scan-ok: header parse in fake router
    const auth = token ? `Bearer ${token}` : null;
    if (!token || !accepted.has(token)) {
      requests.push({ method: req.method ?? "GET", url, auth, status: 401 });
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    requests.push({ method: req.method ?? "GET", url, auth, status: 200 });
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    if (url === "/v1/models" || url.startsWith("/v1/models?")) {
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "claude-sonnet-5-5", object: "model", owned_by: "anthropic" }],
        }),
      );
      return;
    }
    if (url.includes("/messages")) {
      res.end(
        JSON.stringify({
          id: "msg_fake_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        id: "chatcmpl-fake-1",
        object: "chat.completion",
        model: "claude-sonnet-5-5",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind fake CLIProxyAPI router");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startControlServer(instance: PlayerOneInstance): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === "/test-cliproxy" && req.method === "POST") {
        const result = await instance.rpc("providers.testAccount", {
          provider: "cliproxy",
          account: "cliproxy:default",
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }
      if (req.url === "/providers-get" && req.method === "GET") {
        const result = await instance.rpc("providers.get", { id: "cliproxy" });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, result }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    } catch (err) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind control server");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function giveLocalProvider(instance: PlayerOneInstance): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const snapshot = await instance.rpc<{ hash?: string }>("config.get", {});
    try {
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
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 4 || !msg.includes("config changed since last load")) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function seedOpenAiAccount(instance: PlayerOneInstance): Promise<void> {
  const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
  await fs.mkdir(authDir, { recursive: true });
  const authProfilesPath = path.join(authDir, "auth-profiles.json");
  const store = {
    version: 1,
    profiles: {
      "openai:seed-e2e": {
        type: "api_key",
        provider: "openai",
        key: SEED_KEY,
        metadata: { displayName: "Seed E2E" },
      },
    },
  };
  const tmpPath = `${authProfilesPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, authProfilesPath);
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: cliproxy-replace-ui.harness.ts <descriptor.json>");
  }

  const fakeRouter = await startFakeRouterServer([KEY_ONE, KEY_TWO]);
  const fakeRouterB = await startFakeRouterServer([KEY_TWO, KEY_B]);
  let instance: PlayerOneInstance | undefined;
  let control: { url: string; close: () => Promise<void> } | undefined;
  let stopping = false;

  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`cliproxy-replace-ui-harness stopping on ${signal}\n`);
    await control?.close().catch(() => undefined);
    await fakeRouterB.close().catch(() => undefined);
    await fakeRouter.close().catch(() => undefined);
    await instance?.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  instance = await startPlayerOneInstance({
    name: "cliproxy-replace-ui",
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_UPDATE_GATE: "off",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      ...harness.env,
    }),
    config: {
      agents: {
        list: [{ id: "main", default: true, name: "Ready", tools: resolveTools("main") }],
      },
    },
  });

  if (stopping) {
    await fakeRouterB.close().catch(() => undefined);
    await fakeRouter.close().catch(() => undefined);
    await instance.stop().catch(() => undefined);
    process.exit(0);
  }

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await waitForResponsiveInstance(instance);
    await giveLocalProvider(instance);
    await routeDefaultToHarness(instance);
    await seedOpenAiAccount(instance);
    control = await startControlServer(instance);

    const descriptor: CliProxyReplaceHarnessDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      fakeRouterUrl: fakeRouter.baseUrl,
      fakeRouterBUrl: fakeRouterB.baseUrl,
      controlUrl: control.url,
      keyOne: KEY_ONE,
      keyTwo: KEY_TWO,
      keyB: KEY_B,
      sessionKey: "agent:main:main",
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`cliproxy-replace-ui-harness ready ${descriptorPath}\n`);
  } catch (err) {
    await control?.close().catch(() => undefined);
    await fakeRouterB.close().catch(() => undefined);
    await fakeRouter.close().catch(() => undefined);
    await instance.stop().catch(() => undefined);
    throw err;
  }
}

void main();

/**
 * Full-boot isolated instance + loopback fake CLIProxyAPI routers held up for
 * Playwright (`ui/e2e/cliproxy-replace-confirm.spec.ts`, T-1212 PR 1 & PR 2).
 *
 * No real credentials and no outbound provider calls:
 * - CLIProxyAPI calls go solely to the loopback fake routers in this process,
 *   which record every Authorization header and management API write so
 *   Playwright can verify wire key cutover, zero-401 minted key rotation,
 *   same-address pasted rotation, and different-address replace isolation.
 * - One inert fake `openai` key is seeded so OnboardingGate stays open.
 */

import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import { storeRouterMintedClientKey } from "../../src/vault/provider-credentials.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../src/vault/runtime.js";
import { reserveHarnessProvider, routeDefaultToHarness, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const SEED_KEY = "inert-test-key-seed"; // secret-scan-ok: inert fixture
const KEY_ONE = "cpa-e2e-fake-key-one-1111"; // secret-scan-ok: synthetic test fixture
const KEY_TWO = "cpa-e2e-fake-key-two-2222"; // secret-scan-ok: synthetic test fixture
const KEY_THREE = "cpa-e2e-fake-key-three-3333"; // secret-scan-ok: synthetic test fixture
const KEY_MINTED_ONE = "cpa-e2e-fake-minted-one-4444"; // secret-scan-ok: synthetic test fixture
const KEY_B = "cpa-e2e-fake-key-b-5555"; // secret-scan-ok: synthetic test fixture
const MGMT_KEY = "cpa-e2e-fake-mgmt-key-9999"; // secret-scan-ok: synthetic test fixture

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
  keyThree: string;
  keyMintedOne: string;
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

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startFakeRouterServer(
  acceptedKeys: readonly string[],
  options?: { managementKey?: string },
): Promise<{
  baseUrl: string;
  keys: string[];
  mgmtWrites: string[];
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const keys = [...acceptedKeys];
  const mgmtWrites: string[] = [];
  const mgmtRequests: Array<{
    method: string;
    pathname: string;
    status: number;
    hasAuth: boolean;
    tokenLen: number;
    expectedLen: number;
    matched: boolean;
  }> = [];
  const allRequests: Array<{ method: string; rawUrl: string; status: number }> = [];
  const requests: RecordedRequest[] = [];
  const managementKey = options?.managementKey;

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (pathname === "/__test__/requests" && req.method === "GET") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ requests }));
      return;
    }
    if (pathname === "/__test__/requests" && req.method === "DELETE") {
      requests.length = 0;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === "/__test__/keys" && req.method === "GET") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          keys: [...keys],
          mgmtWrites: [...mgmtWrites],
          mgmtRequests: [...mgmtRequests],
          allRequests: [...allRequests],
        }),
      );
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

    // CLIProxyAPI management endpoints (/v0/management/* and /v8/management/*).
    if (pathname.startsWith("/v0/management/") || pathname.startsWith("/v8/management/")) {
      const matched = Boolean(managementKey && token === managementKey);
      if (!matched) {
        allRequests.push({ method: req.method ?? "GET", rawUrl, status: 401 });
        mgmtRequests.push({
          method: req.method ?? "GET",
          pathname,
          status: 401,
          hasAuth: Boolean(authHeader),
          tokenLen: token?.length ?? 0,
          expectedLen: managementKey?.length ?? 0,
          matched: false,
        });
        res.statusCode = 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "unauthorized_management" }));
        return;
      }
      allRequests.push({ method: req.method ?? "GET", rawUrl, status: 200 });
      mgmtRequests.push({
        method: req.method ?? "GET",
        pathname,
        status: 200,
        hasAuth: Boolean(authHeader),
        tokenLen: token?.length ?? 0,
        expectedLen: managementKey?.length ?? 0,
        matched: true,
      });
      if (pathname === "/v0/management/api-keys") {
        if (req.method === "GET") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ "api-keys": [...keys] }));
          return;
        }
        if (req.method === "PATCH") {
          const rawBody = await readRequestBody(req);
          const body = JSON.parse(rawBody || "{}") as { old?: string; new?: string };
          const oldVal = typeof body.old === "string" ? body.old : "";
          const newVal = typeof body.new === "string" ? body.new : "";
          const at = keys.indexOf(oldVal);
          if (at >= 0) {
            keys[at] = newVal;
          } else if (newVal) {
            keys.push(newVal);
          }
          mgmtWrites.push(oldVal === newVal ? "add" : "replace");
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "DELETE") {
          const index = Number(parsedUrl.searchParams.get("index"));
          if (Number.isInteger(index) && index >= 0 && index < keys.length) {
            keys.splice(index, 1);
            mgmtWrites.push("delete");
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.statusCode = 400;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "invalid_index" }));
          return;
        }
      }
      if (
        (pathname === "/v0/management/auth-files" || pathname === "/v8/management/credentials") &&
        req.method === "GET"
      ) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ files: [] }));
        return;
      }
      if (req.url === "/gateway-log" && req.method === "GET") {
        const logText = await fs.readFile(instance.logPath, "utf8").catch(() => "");
        const lines = logText.split(/\r?\n/u).slice(-60);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, lines }));
        return;
      }
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (!token || !keys.includes(token)) {
      allRequests.push({ method: req.method ?? "GET", rawUrl, status: 401 });
      requests.push({ method: req.method ?? "GET", url: rawUrl, auth, status: 401 });
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    allRequests.push({ method: req.method ?? "GET", rawUrl, status: 200 });
    requests.push({ method: req.method ?? "GET", url: rawUrl, auth, status: 200 });
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    if (pathname === "/v1/models") {
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "claude-sonnet-5-5", object: "model", owned_by: "anthropic" }],
        }),
      );
      return;
    }
    if (pathname.includes("/messages")) {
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
    keys,
    mgmtWrites,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function seedMintedKeyAndLinkManagement(
  instance: PlayerOneInstance,
  fakeRouterUrl: string,
): Promise<{ mintedVaultItemId: string; mgmtVaultItemId: string }> {
  const vaultDbPath = path.join(instance.stateDir, "vault.db");
  setVaultRuntimeOptionsForTests({ dbPath: vaultDbPath, env: instance.env });
  try {
    const service = await getVaultService();
    const minted = await storeRouterMintedClientKey({
      provider: "cliproxy",
      label: "default",
      value: KEY_MINTED_ONE,
      boundEndpoint: `${fakeRouterUrl}/v1`,
    });
    const mgmt = await service.createItem(
      {
        principalType: "operator",
        principalId: "operator-ui",
        operator: true,
        consumer: "operator-ui",
        purpose: "seed fake router management key for E2E",
      },
      {
        accessMode: "owner-managed",
        material: Buffer.from(MGMT_KEY, "utf8"),
        metadata: {
          kind: "secret-text",
          exposure: "secure-only",
          title: "Fake router management key",
          tags: ["router-management", "cliproxy"],
          aliases: ["cliproxy:management"],
          provenance: { sourceType: "router-panel-ui-capture" },
        },
      },
    );

    await instance.rpc("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: `${fakeRouterUrl}/v1` },
      profileLabel: "default",
      credentialRef: minted.ref,
    });
    await instance.rpc("routers.panel.setManagementKey", {
      instanceId: "cliproxy",
      vaultItemId: mgmt.id,
    });
    await instance.rpc("models.flushCaches", {}).catch(() => undefined);
    return { mintedVaultItemId: minted.ref.id, mgmtVaultItemId: mgmt.id };
  } finally {
    closeVaultRuntimeForTests();
  }
}

async function startControlServer(
  instance: PlayerOneInstance,
  fakeRouterUrl: string,
): Promise<{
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
      if (req.url === "/set-owner-billing" && req.method === "POST") {
        const billing = await instance.rpc("providers.setBilling", {
          profileId: "cliproxy:default",
          mode: "flat_rate",
        });
        const modelBilling = await instance.rpc("providers.setModelBilling", {
          profileId: "cliproxy:default",
          modelId: "claude-sonnet-5-5",
          mode: "free",
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, billing, modelBilling }));
        return;
      }
      if (req.url === "/profile-state" && req.method === "GET") {
        const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
        const raw = await fs.readFile(path.join(authDir, "auth-profiles.json"), "utf8");
        const parsed = JSON.parse(raw) as {
          profiles?: Record<string, Record<string, unknown>>;
          ownerBilling?: Record<string, Record<string, unknown>>;
          order?: Record<string, string[]>;
        };
        const profile = parsed.profiles?.["cliproxy:default"] ?? null;
        const provider = await instance.rpc("providers.get", { id: "cliproxy" });
        const panelStatus = await instance.rpc("routers.panel.status", { instanceId: "cliproxy" });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            ownerBilling: parsed.ownerBilling?.["cliproxy:default"] ?? null,
            keyRef: profile?.keyRef ?? null,
            order: parsed.order?.cliproxy ?? null,
            provider,
            panelStatus,
          }),
        );
        return;
      }
      if (req.url === "/seed-minted-router" && req.method === "POST") {
        const seeded = await seedMintedKeyAndLinkManagement(instance, fakeRouterUrl);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, ...seeded }));
        return;
      }
      if (req.url === "/gateway-log" && req.method === "GET") {
        const logText = await fs.readFile(instance.logPath, "utf8").catch(() => "");
        const lines = logText.split(/\r?\n/u).slice(-60);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, lines }));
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

  const fakeRouter = await startFakeRouterServer([KEY_ONE, KEY_TWO, KEY_THREE, KEY_MINTED_ONE], {
    managementKey: MGMT_KEY,
  });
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
    control = await startControlServer(instance, fakeRouter.baseUrl);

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
      keyThree: KEY_THREE,
      keyMintedOne: KEY_MINTED_ONE,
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

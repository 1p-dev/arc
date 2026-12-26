/**
 * Full-boot fresh-install instance (`onboarded: false`) with ONE inert fake
 * `anthropic` API-key account pointed at a tiny loopback Anthropic-messages
 * proxy backed by `player-one-test-harness`, held up for Playwright
 * (`ui/e2e/onboarding-cheap-greeting.spec.ts`).
 *
 * Unlike `onboarding-reload-vault-ui.harness.ts`, this harness does NOT install
 * a custom default routing override: it uses the real curated `anthropic`
 * provider redirected via `models.providers.anthropic.baseUrl` to the loopback
 * proxy, which records the exact wire request (real `model`, `output_config`,
 * `tools`, `system`, `messages`) and forwards to `player-one-test-harness` as
 * `anthropic-128k` (restoring the requested model id in the SSE response).
 * That exercises the real fresh-install routing ladder, prompt assembly, tool
 * disabling, and Anthropic catalogue usage/cost accounting end to end with zero
 * real credentials and zero outbound network calls.
 */

import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AuthProfileStore } from "../../src/agents/auth-profiles/types.js";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import type { AccountYes } from "../../src/canon/account-routability.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../src/canon/paths.js";
import { HARNESS_SCENARIO_HEADER } from "../../src/canon/wire-headers.js";
import { ONBOARDING_SESSION_KEY } from "../../src/platform/onboarding-kickoff.js";
import { reserveHarnessProvider, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const FAKE_ANTHROPIC_KEY = "sk-ant-inert-test-key-onboarding"; // secret-scan-ok: inert fixture
const FAKE_PROFILE_ID = "anthropic:fake-fresh";
const HARNESS_ANTHROPIC_MODEL = "anthropic-128k";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BOOTSTRAP_TEMPLATE_PATH = path.join(REPO_ROOT, "deploy", "templates", "BOOTSTRAP.md");

export type ProxyWireCapture = {
  id: string;
  protocol: string;
  path: string;
  rawBytes: number;
  estimatedInputTokens: number;
  responseStatus: number;
  body: Record<string, unknown>;
};

export type OnboardingCheapGreetingDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  onboardingSessionKey: string;
  logPath: string;
};

async function readStreamText(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Start a tiny loopback server that both:
 * - proxies `/v1/messages` to `harnessOrigin/v1/messages` (capturing the exact
 *   unmodified Anthropic request body with real curated model ids such as
 *   `claude-haiku-5-5` and `claude-opus-5-5`, translating to `anthropic-128k`
 *   only on the harness hop, and restoring the requested model id in SSE), and
 * - serves `/captures`, `/usage`, and `/history` for Playwright assertions.
 */
async function startProxyAndControlServer(params: {
  harnessOrigin: string;
  getInstance: () => PlayerOneInstance | undefined;
}): Promise<{ server: http.Server; url: string }> {
  const captures: ProxyWireCapture[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (req.method === "GET" && url.pathname === "/captures") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ requests: captures }));
          return;
        }
        if (req.method === "GET" && url.pathname === "/usage") {
          const instance = params.getInstance();
          if (!instance) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "instance_not_ready" }));
            return;
          }
          const payload = await instance.rpc("sessions.usage", {
            key: ONBOARDING_SESSION_KEY,
            limit: 10,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }
        if (req.method === "GET" && url.pathname === "/history") {
          const instance = params.getInstance();
          if (!instance) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "instance_not_ready" }));
            return;
          }
          const payload = await instance.rpc("chat.history", {
            sessionKey: ONBOARDING_SESSION_KEY,
            limit: 50,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }

        if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/messages")) {
          const rawBody = await readStreamText(req);
          const parsed = JSON.parse(rawBody) as Record<string, unknown>;
          const originalModel = typeof parsed.model === "string" ? parsed.model : HARNESS_ANTHROPIC_MODEL;
          // Real Claude Opus 5.5 has a 1M context window and excludes
          // `defer_loading: true` tools from input tokens; the harness's
          // `anthropic-128k` row has a 128k cap and estimates tokens from raw
          // JSON length, so drop deferred-only tool definitions on the harness
          // hop while recording the exact unmodified request in `captures`.
          const rawTools = Array.isArray(parsed.tools) ? parsed.tools : undefined;
          const forwardedTools = rawTools?.filter(
            (tool) =>
              !(tool && typeof tool === "object" && (tool as { defer_loading?: unknown }).defer_loading === true),
          );
          const forwardedBody = JSON.stringify({
            ...parsed,
            model: HARNESS_ANTHROPIC_MODEL,
            ...(forwardedTools !== undefined ? { tools: forwardedTools } : {}),
          });

          const upstream = await fetch(`${params.harnessOrigin}${url.pathname}${url.search}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [HARNESS_SCENARIO_HEADER]: ONBOARDING_SESSION_KEY,
            },
            body: forwardedBody,
          });

          const responseText = await upstream.text();
          const rewritten = responseText.replaceAll(
            JSON.stringify(HARNESS_ANTHROPIC_MODEL),
            JSON.stringify(originalModel),
          );

          captures.push({
            id: `proxy-${captures.length + 1}`,
            protocol: "anthropic-messages",
            path: url.pathname,
            rawBytes: Buffer.byteLength(rawBody, "utf8"),
            estimatedInputTokens: Math.ceil(rawBody.length / 4), // secret-scan-ok: deterministic estimate
            responseStatus: upstream.status,
            body: parsed,
          });

          const contentType = upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8";
          res.writeHead(upstream.status, { "content-type": contentType });
          res.end(rewritten);
          return;
        }

        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found", path: url.pathname }));
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("control/proxy server did not bind a TCP port");
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
}

/**
 * Redirect `anthropic` API requests to the loopback proxy while keeping real
 * curated catalogue models, pricing, and fresh-install routing intact.
 * Retries on `config changed since last load` in case a late full-boot step
 * writes `1p.json` between `config.get` and `config.patch`.
 */
async function pointAnthropicAtProxy(instance: PlayerOneInstance, proxyUrl: string): Promise<void> {
  const raw = JSON.stringify({
    models: {
      providers: {
        anthropic: {
          baseUrl: proxyUrl,
          models: [],
        },
      },
    },
  });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const snapshot = await instance.rpc<{ hash?: string }>("config.get", {});
    try {
      await instance.rpc("config.patch", {
        raw,
        baseHash: snapshot.hash,
        acknowledged_skills_loaded: true,
      });
      return;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt < 5 && msg.includes("config changed since last load")) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Seed one inert fake Anthropic API-key profile so OnboardingGate opens while BootstrapGate stays active.
 *
 * The key bills per use, so a chat uses it by itself only with the operator's
 * recorded yes. A person gives it on the last step of adding the account; here
 * it is written beside the key, since the page's own call answers an operator's
 * browser only. Whatever the boot already put in the store is kept.
 */
async function seedFakeAnthropicAccount(instance: PlayerOneInstance): Promise<void> {
  const authDir = resolvePlayerOneCanonicalAuthDir(instance.env);
  await fs.mkdir(authDir, { recursive: true });
  const authProfilesPath = path.join(authDir, "auth-profiles.json");
  const existing = await fs
    .readFile(authProfilesPath, "utf8")
    .then((raw) => JSON.parse(raw) as Partial<AuthProfileStore>)
    .catch(() => ({}) as Partial<AuthProfileStore>);
  const yes: AccountYes = { by: "operator", at: Date.now(), via: "add", phrase: "pay_per_use" };
  const store: AuthProfileStore = {
    ...existing,
    version: existing.version ?? 1,
    profiles: {
      ...existing.profiles,
      [FAKE_PROFILE_ID]: {
        type: "api_key",
        provider: "anthropic",
        key: FAKE_ANTHROPIC_KEY,
        metadata: { displayName: "Fake Anthropic Fresh" },
      },
    },
    accountPlace: { ...existing.accountPlace, [FAKE_PROFILE_ID]: "routable" },
    accountYes: { ...existing.accountYes, [FAKE_PROFILE_ID]: { chat: yes } },
  };
  const tmpPath = `${authProfilesPath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, authProfilesPath);

  const onboard = await instance.rpc<{ hasCredentials?: boolean }>("onboard.status", {});
  if (onboard.hasCredentials !== true) {
    throw new Error(`${instance.name} reports hasCredentials !== true; UI would sit on OnboardingGate`);
  }
  const onboarding = await instance.rpc<{ onboarded?: boolean }>("onboarding.status", {});
  if (onboarding.onboarded !== false) {
    throw new Error(`${instance.name} expected fresh install (onboarded: false), got ${JSON.stringify(onboarding)}`);
  }
  // A changed rule on who pays should fail here, by name, and not as a greeting that never comes.
  const used = await instance.rpc<{ rows?: Array<{ kind?: string; routable?: boolean }> }>("providers.usedFor", {
    profileId: FAKE_PROFILE_ID,
  });
  if (used.rows?.find((row) => row.kind === "chat")?.routable !== true) {
    throw new Error(`${instance.name}: a chat does not use the seeded key by itself: ${JSON.stringify(used)}`);
  }
}

async function main(): Promise<void> {
  const descriptorPath = process.argv[2];
  if (!descriptorPath) {
    throw new Error("usage: onboarding-cheap-greeting-ui.harness.ts <descriptor.json>");
  }

  // Seed a fresh main workspace with the real untouched BOOTSTRAP.md and no
  // workspace-state.json setupCompletedAt, matching a brand-new install.
  const mainWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "onboarding-cheap-greeting-ws-"));
  await fs.copyFile(BOOTSTRAP_TEMPLATE_PATH, path.join(mainWorkspace, "BOOTSTRAP.md"));

  let instance: PlayerOneInstance | undefined;
  let proxyServer: http.Server | undefined;
  let stopping = false;
  const cleanup = async () => {
    if (proxyServer) {
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
      proxyServer = undefined;
    }
    await fs.rm(mainWorkspace, { recursive: true, force: true }).catch(() => undefined);
  };
  const stop = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    process.stdout.write(`onboarding-cheap-greeting-ui-harness stopping on ${signal}\n`);
    if (instance) {
      await instance.stop();
    }
    await cleanup();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  const harness = await reserveHarnessProvider();
  const proxy = await startProxyAndControlServer({
    harnessOrigin: harness.origin,
    getInstance: () => instance,
  });
  proxyServer = proxy.server;

  instance = await startPlayerOneInstance({
    name: "onboarding-cheap-greeting",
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
        list: [{ id: "main", default: true, name: "Ready", workspace: mainWorkspace, tools: resolveTools("main") }],
      },
    },
  });

  if (stopping) {
    await instance.stop();
    await cleanup();
    process.exit(0);
  }

  try {
    await waitForProvisionedAgent(instance, { agentId: "main" });
    await waitForResponsiveInstance(instance);
    await pointAnthropicAtProxy(instance, proxy.url);
    await seedFakeAnthropicAccount(instance);

    const descriptor: OnboardingCheapGreetingDescriptor = {
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      controlUrl: proxy.url,
      onboardingSessionKey: ONBOARDING_SESSION_KEY,
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`onboarding-cheap-greeting-ui-harness ready ${descriptorPath}\n`);
  } catch (error) {
    await instance.stop();
    await cleanup();
    throw error;
  }

  if (stopping) {
    await instance.stop();
    await cleanup();
    process.exit(0);
  }
  setInterval(() => {}, 1 << 30);
}

await main();

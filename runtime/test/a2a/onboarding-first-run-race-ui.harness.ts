/**
 * Full-boot fresh-install instance (`onboarded: false`, ZERO providers at boot)
 * held up for Playwright (`ui/e2e/onboarding-first-run-race.spec.ts`, T-1212).
 *
 * Supports two modes via `--mode`:
 * - `late-plan` (main hosted customer case): starts with zero providers and a
 *   test-only loopback fake `PlayerOnePlanSource`. After Playwright connects
 *   and observes OnboardingGate, Playwright POSTs `/trigger-plan-nudge` which
 *   switches the fake source to return a free-trial plan and sends the real
 *   `POST /platform/ai-plans/check` HTTP nudge to the gateway. A test-only
 *   child preload redirects `https://providers.1p.dev` requests strictly to the
 *   loopback proxy -> `player-one-test-harness` (zero outbound network calls,
 *   zero real credentials, production allowlist unchanged).
 * - `slow-router`: starts with zero providers and a loopback fake CLIProxyAPI
 *   router whose first `GET /v1/models` discovery call is deliberately delayed
 *   by 4,200 ms (safely under `discoverOpenAICompatibleLocalModels`'s 5,000 ms
 *   fetch timeout, and longer than `ONBOARDING_KICKOFF_ROUTE_WAIT_MS` = 3,000 ms),
 *   exercising both the bounded server wait and the UI's `waiting_for_route` ->
 *   `config.changed` wake-up through the real Add Account -> Used for ->
 *   BootstrapChat flow.
 */

import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTools } from "../../src/agents/tools/policy/agent-groups.js";
import { HARNESS_SCENARIO_HEADER } from "../../src/canon/wire-headers.js";
import { ONBOARDING_SESSION_KEY } from "../../src/platform/onboarding-kickoff.js";
import { reserveHarnessProvider, waitForResponsiveInstance } from "./harness-provider.js";
import { startPlayerOneInstance, waitForProvisionedAgent, type PlayerOneInstance } from "./player-one-instance.js";

const START_TIMEOUT_MS = 10 * 60 * 1000;
const HARNESS_ANTHROPIC_MODEL = "anthropic-128k";
const SLOW_DISCOVERY_DELAY_MS = 4_200;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BOOTSTRAP_TEMPLATE_PATH = path.join(REPO_ROOT, "ops", "deploy", "templates", "BOOTSTRAP.md");

type HarnessMode = "late-plan" | "slow-router";

export type RaceProxyCapture = {
  id: string;
  protocol: string;
  path: string;
  responseStatus: number;
  body: Record<string, unknown>;
};

export type OnboardingFirstRunRaceDescriptor = {
  mode: HarnessMode;
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  routerBaseUrl: string;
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

function parseArgs(argv: readonly string[]): { mode: HarnessMode; descriptorPath: string } {
  let mode: HarnessMode = "late-plan";
  let descriptorPath = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (next !== "late-plan" && next !== "slow-router") {
        throw new Error(`invalid --mode: ${String(next)}`);
      }
      mode = next;
      i += 1;
    } else if (!descriptorPath) {
      descriptorPath = arg;
    }
  }
  if (!descriptorPath) {
    throw new Error("usage: onboarding-first-run-race-ui.harness.ts --mode <late-plan|slow-router> <descriptor.json>");
  }
  return { mode, descriptorPath };
}

async function startProxyAndControlServer(params: {
  mode: HarnessMode;
  harnessOrigin: string;
  getInstance: () => PlayerOneInstance | undefined;
}): Promise<{ server: http.Server; url: string }> {
  const captures: RaceProxyCapture[] = [];
  let planReady = false;
  let modelsRequests = 0;
  let firstModelsDelayMs = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (req.method === "GET" && url.pathname === "/captures") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              requests: captures,
              modelsRequests,
              firstModelsDelayMs,
              planReady,
            }),
          );
          return;
        }

        if (req.method === "GET" && url.pathname === "/fake-plan-check") {
          if (!planReady) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "none" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              plans: [
                {
                  id: "trial-e2e",
                  name: "Starter Trial",
                  tier: "free-trial",
                  displayName: "Player One AI",
                  status: "active",
                  baseUrl: "https://providers.1p.dev",
                  key: "p1-trial-inert-e2e-key-0001", // secret-scan-ok: inert E2E fixture
                  model: {
                    ref: "anthropic/claude-haiku-5-5",
                    wire: "anthropic-messages",
                    effort: "low",
                    tools: [],
                  },
                },
              ],
            }),
          );
          return;
        }

        if (req.method === "POST" && url.pathname === "/trigger-plan-nudge") {
          const instance = params.getInstance();
          if (!instance) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "instance_not_ready" }));
            return;
          }
          planReady = true;
          const nudgeRes = await fetch(`${instance.httpUrl}/platform/ai-plans/check`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${instance.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              id: "e2e-late-plan-1",
              revision: 1,
              reason: "e2e-late-claim",
              at: Date.now(),
            }),
          });
          const body = await nudgeRes.text();
          res.writeHead(nudgeRes.status, { "content-type": "application/json" });
          res.end(body);
          return;
        }

        // Fake CLIProxyAPI discovery endpoint: deliberately slow on the first
        // call in slow-router mode so the welcome turn opens before discovery lands.
        if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
          modelsRequests += 1;
          const isFirstSlow = params.mode === "slow-router" && modelsRequests === 1;
          const startedAt = Date.now();
          if (isFirstSlow) {
            await new Promise((resolve) => setTimeout(resolve, SLOW_DISCOVERY_DELAY_MS));
            firstModelsDelayMs = Date.now() - startedAt;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              object: "list",
              data: [
                {
                  id: "claude-haiku-5-5",
                  object: "model",
                  owned_by: "anthropic",
                },
              ],
            }),
          );
          return;
        }

        if (req.method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/messages")) {
          const rawBody = await readStreamText(req);
          const parsed = (rawBody.trim() ? JSON.parse(rawBody) : {}) as Record<string, unknown>;
          if (typeof parsed.model !== "string" || !parsed.model.trim()) {
            // Capability probe (`probeRouterCapabilitiesDefault`) sends `{}`; answer 400
            // like a real CLIProxyAPI native Anthropic endpoint without counting as a turn.
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                type: "error",
                error: { type: "invalid_request_error", message: "model required" },
              }),
            );
            return;
          }
          const originalModel = parsed.model;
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

          const upstream = await fetch(`${params.harnessOrigin}/v1/messages${url.search}`, {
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
            responseStatus: upstream.status,
            body: parsed,
          });

          const contentType = upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8";
          res.writeHead(upstream.status, { "content-type": contentType });
          res.end(rewritten);
          return;
        }

        if (
          req.method === "POST" &&
          (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
        ) {
          const rawBody = await readStreamText(req);
          const parsed = (rawBody.trim() ? JSON.parse(rawBody) : {}) as Record<string, unknown>;
          if (typeof parsed.model !== "string" || !parsed.model.trim()) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "model required" } }));
            return;
          }
          const originalModel = parsed.model;
          const forwardedBody = JSON.stringify({
            ...parsed,
            model: "openai-128k",
          });

          const upstream = await fetch(`${params.harnessOrigin}/v1/chat/completions${url.search}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              [HARNESS_SCENARIO_HEADER]: ONBOARDING_SESSION_KEY,
            },
            body: forwardedBody,
          });
          const responseText = await upstream.text();
          const rewritten = responseText.replaceAll(JSON.stringify("openai-128k"), JSON.stringify(originalModel));

          captures.push({
            id: `proxy-${captures.length + 1}`,
            protocol: "openai-completions",
            path: url.pathname,
            responseStatus: upstream.status,
            body: parsed,
          });

          const contentType = upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8";
          res.writeHead(upstream.status, { "content-type": contentType });
          res.end(rewritten);
          return;
        }

        if (req.method === "POST" && (url.pathname === "/v1/responses" || url.pathname === "/responses")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "model required" } }));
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
 * Write a test-only Node `--import` preload for `late-plan` mode that:
 * 1. Redirects `https://providers.1p.dev/...` fetches in the child gateway
 *    process to our loopback proxy (so `player-one-trial`'s approved-origin
 *    security guard stays intact and zero traffic leaves loopback), and
 * 2. Registers a fake `PlayerOnePlanSource` on the process-global singleton
 *    slot read by `player-one/plugin-sdk/player-one-plans`.
 */
async function writeLatePlanPreload(dir: string, proxyUrl: string): Promise<string> {
  const preloadPath = path.join(dir, "late-plan-preload.mjs");
  const code = `
const PROXY_ORIGIN = ${JSON.stringify(proxyUrl)};
const origFetch = globalThis.fetch.bind(globalThis);

globalThis.fetch = function redirectedFetch(input, init) {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url;
  if (typeof rawUrl === "string" && rawUrl.startsWith("https://providers.1p.dev")) {
    const rewritten = PROXY_ORIGIN + rawUrl.slice("https://providers.1p.dev".length);
    if (typeof input === "string" || input instanceof URL) {
      return origFetch(rewritten, init);
    }
    return origFetch(new Request(rewritten, input), init);
  }
  return origFetch(input, init);
};

const PLAN_KEY = Symbol.for("player-one.playerOnePlanSourceState");
const slot = globalThis[PLAN_KEY] ?? (globalThis[PLAN_KEY] = { source: undefined });
slot.source = {
  id: "e2e-fake-player-one-cloud",
  async check() {
    const res = await origFetch(PROXY_ORIGIN + "/fake-plan-check");
    return await res.json();
  },
};
`;
  await fs.writeFile(preloadPath, code, "utf8");
  return preloadPath;
}

async function main(): Promise<void> {
  const { mode, descriptorPath } = parseArgs(process.argv.slice(2));

  const mainWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), `onboarding-race-${mode}-ws-`));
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
    process.stdout.write(`onboarding-first-run-race-ui-harness (${mode}) stopping on ${signal}\n`);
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
    mode,
    harnessOrigin: harness.origin,
    getInstance: () => instance,
  });
  proxyServer = proxy.server;

  const extraEnv: Record<string, string> = {};
  if (mode === "late-plan") {
    const preloadPath = await writeLatePlanPreload(mainWorkspace, proxy.url);
    extraEnv.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--import ${preloadPath}`].filter(Boolean).join(" ");
  }

  instance = await startPlayerOneInstance({
    name: `onboarding-race-${mode}`,
    boot: "full",
    startTimeoutMs: START_TIMEOUT_MS,
    env: ({ httpUrl }) => ({
      PLAYER_ONE_NO_RESPAWN: "1",
      PLAYER_ONE_UPDATE_GATE: "off",
      PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl,
      ...harness.env,
      ...extraEnv,
    }),
    config: {
      agents: {
        list: [
          {
            id: "main",
            default: true,
            name: "Ready",
            workspace: mainWorkspace,
            tools: resolveTools("main"),
          },
        ],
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

    const onboard = await instance.rpc<{ hasCredentials?: boolean }>("onboard.status", {});
    if (onboard.hasCredentials !== false) {
      throw new Error(`expected zero credentials at boot for ${mode}, got ${JSON.stringify(onboard)}`);
    }
    const onboarding = await instance.rpc<{ onboarded?: boolean }>("onboarding.status", {});
    if (onboarding.onboarded !== false) {
      throw new Error(`expected onboarded: false at boot for ${mode}, got ${JSON.stringify(onboarding)}`);
    }

    const descriptor: OnboardingFirstRunRaceDescriptor = {
      mode,
      name: instance.name,
      httpUrl: instance.httpUrl,
      wsUrl: instance.wsUrl,
      gatewayToken: instance.gatewayToken,
      harnessOrigin: harness.origin,
      controlUrl: proxy.url,
      routerBaseUrl: `${proxy.url}/v1`,
      onboardingSessionKey: ONBOARDING_SESSION_KEY,
      logPath: instance.logPath,
    };
    await fs.writeFile(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
    process.stdout.write(`onboarding-first-run-race-ui-harness ready ${descriptorPath}\n`);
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

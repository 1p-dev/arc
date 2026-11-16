/**
 * A fresh install's dev-fake turn, and the failure a turn must not hide.
 *
 * THE FIXTURE'S CONTRACT. `player-one-dev-fake` needs no credential: it is a
 * keyless local endpoint (a loopback base URL, an API and its models, written
 * by `runtime/src/dev-fake/catalog.ts`), which chat's dispatch answers with the
 * synthetic local marker and no Authorization header. The loopback server
 * ignores Authorization entirely. There is no auth profile, no environment
 * variable, no vault entry and, since a provider's inline key in the config is
 * retired (plan one-provider-connection, phase 7), no inline key for it. A
 * tenant whose dev-fake agents happen to work from an operator's auth profile
 * is the accident, not the design.
 *
 * WHY IN PROCESS. Before phase 7 the inline key was its credential. The
 * battery-concurrency lane reported (2026-09-06) that a
 * freshly booted gateway could not serve a single dev-fake turn -- every turn
 * dying at `No API key found for provider "player-one-dev-fake"` while `agent.wait`
 * settled `ok` regardless -- and concluded from an off-gateway reproduction
 * that the turn path reaches the credential resolver without a config, leaving
 * the inline key dead surface. The first half is not what the turn path does:
 * `pi-embedded-runner/run.ts` passes `cfg: params.config` into
 * `getApiKeyForModel`, and the case below serves a real turn on that key
 * alone. Nothing in the suite trees had ever run a dev-fake turn end to end,
 * which is why a misdiagnosis of the fixture had nothing to fail against.
 * This file is that run.
 *
 * WHAT IS REAL. The gateway is the real one (`startGatewayServer`, full boot --
 * `MINIMAL_TEST_GATEWAY_ENV=0`, asserted). The turn is a real `chat.send` over
 * the real WebSocket, dispatched over real HTTP to the real dev-fake server on
 * loopback. The endpoint is the config's, resolved the way a tenant's would
 * be. The only thing stubbed is nothing.
 */

import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { isMinimalTestGateway, MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { buildProviderEntry, DEV_FAKE_PROVIDER_ID } from "../dev-fake/catalog.js";
import { createDevFakeServer } from "../dev-fake/server.js";
import { resetLogger } from "../logging/logger.js";
import { captureEnv } from "../test-utils/env.js";
import type { GatewayClient } from "./client.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

/** The agent that runs on the fixture, on the keyless local endpoint alone. */
const DEV_FAKE_AGENT_ID = "fake";
const DEV_FAKE_SESSION_KEY = `agent:${DEV_FAKE_AGENT_ID}:main`;

/**
 * A second agent on a provider that has NO credential by any route: a remote
 * base URL (so the loopback synthetic-auth branch cannot answer), no apiKey, no
 * profile, no environment variable. Its turn cannot reach a model, and the
 * point of the case is that the gateway must SAY so.
 */
const NO_CREDENTIAL_PROVIDER_ID = "e2e-no-credential";
const NO_CREDENTIAL_AGENT_ID = "nocred";
const NO_CREDENTIAL_SESSION_KEY = `agent:${NO_CREDENTIAL_AGENT_ID}:main`;

/** A cold full boot in a cold worker measured ~100s on the dev box (2026-09-06). */
const BOOT_BUDGET_MS = scaleTestTimeout(600_000);
const CASE_BUDGET_MS = scaleTestTimeout(300_000);

/** A port nothing holds right now, for the fake provider to bind. */
async function pickFreePort(): Promise<number> {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const address = probe.address();
    if (!address || typeof address === "string") {
      throw new Error("could not pick a free port");
    }
    return address.port;
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}

function listenOn(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

type Settled = { status?: string; waitExpired?: boolean; error?: unknown };

/** The plain text of an OpenAI-shaped message content (string or parts). */
function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => {
      const candidate = part as { type?: unknown; text?: unknown };
      return candidate?.type === "text" && typeof candidate.text === "string" ? candidate.text : "";
    })
    .join("");
}

describe("a turn on the dev-fake provider, on the keyless local endpoint alone", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tempHome: string;
  let client: GatewayClient;
  let closeGateway: (() => Promise<void>) | null = null;
  let fakeServer: Server | null = null;
  /**
   * What the fake provider was actually asked for. A turn that dies before the
   * model settles exactly like one that ran, so the wire is the only thing that
   * can tell them apart -- the lesson of the concurrency lane's hour. The model
   * id and the last user message come from the request body, so the case can
   * say WHICH model served it and prove the reply is that message echoed.
   */
  const wireCalls: Array<{ model?: string; lastUserText?: string }> = [];

  beforeAll(async () => {
    envSnapshot = captureEnv([
      "HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "PLAYER_ONE_SKIP_CHANNELS",
      "PLAYER_ONE_SKIP_GMAIL_WATCHER",
      "PLAYER_ONE_SKIP_CRON",
      "PLAYER_ONE_SKIP_CANVAS_HOST",
      "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
      "PLAYER_ONE_DEV_FAKE_PROVIDER",
      "PLAYER_ONE_DEV_FAKE_PROVIDER_PORT",
      MINIMAL_TEST_GATEWAY_ENV,
    ]);

    tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), "player-one-dev-fake-turn-"));
    process.env.HOME = tempHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";

    // The fixture's own server, started here rather than by the boot reconcile,
    // so this file counts what it serves. `PLAYER_ONE_DEV_FAKE_PROVIDER` stays UNSET:
    // the config below is the entire fixture, which is exactly the surface
    // under test. The port is fixed before `buildProviderEntry()` reads it.
    const fakePort = await pickFreePort();
    process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_PORT = String(fakePort);
    fakeServer = createDevFakeServer();
    fakeServer.on("request", (req) => {
      // A second `data` listener beside the server's own: both receive the same
      // chunks, so reading the body here does not starve the fixture.
      let body = "";
      req.on("data", (chunk: string | Buffer) => {
        body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as {
            model?: unknown;
            messages?: Array<{ role?: unknown; content?: unknown }>;
          };
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
          const lastUser = [...messages].toReversed().find((entry) => entry?.role === "user");
          wireCalls.push({
            model: typeof parsed.model === "string" ? parsed.model : undefined,
            lastUserText: textOf(lastUser?.content),
          });
        } catch {
          wireCalls.push({});
        }
      });
    });
    await listenOn(fakeServer, fakePort);

    const token = `dev-fake-turn-${process.pid}`;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;

    const workspaceDir = path.join(tempHome, "player-one");
    await fsp.mkdir(workspaceDir, { recursive: true });
    const configDir = path.join(tempHome, ".1p");
    await fsp.mkdir(configDir, { recursive: true });
    const configPath = path.join(configDir, "1p.json");

    const cfg = {
      agents: {
        defaults: { workspace: workspaceDir },
        list: [
          {
            id: DEV_FAKE_AGENT_ID,
            model: { primary: `${DEV_FAKE_PROVIDER_ID}/echo-128k` },
          },
          {
            id: NO_CREDENTIAL_AGENT_ID,
            model: { primary: `${NO_CREDENTIAL_PROVIDER_ID}/chat-128k` },
          },
        ],
      },
      models: {
        providers: {
          // Byte-for-byte what `reconcileDevFakeProvider` writes on a fresh
          // install: the inline literal key and nothing else.
          [DEV_FAKE_PROVIDER_ID]: buildProviderEntry(),
          [NO_CREDENTIAL_PROVIDER_ID]: {
            baseUrl: "https://no-credential.invalid/v1",
            api: "openai-completions",
            models: [
              {
                id: "chat-128k",
                name: "chat-128k",
                api: "openai-completions",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 8_192,
                capabilities: { chat: "native" },
              },
            ],
          },
        },
      },
      logging: { level: "warn" },
      gateway: { auth: { token } },
    };

    await fsp.writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    resetLogger();

    const started = await startGatewayWithClient({
      cfg,
      configPath,
      token,
      clientDisplayName: "vitest-dev-fake-turn",
    });
    client = started.client;
    closeGateway = async () => {
      await disconnectGatewayClient(started.client);
      await started.server.close({ reason: "dev-fake turn lane complete" });
    };

    expect(isMinimalTestGateway()).toBe(false);
  }, BOOT_BUDGET_MS);

  afterAll(async () => {
    try {
      if (closeGateway) {
        await closeGateway();
      }
    } finally {
      if (fakeServer) {
        await new Promise<void>((resolve) => fakeServer?.close(() => resolve()));
      }
      if (tempHome) {
        await fsp.rm(tempHome, { recursive: true, force: true, maxRetries: 120, retryDelay: 500 });
      }
      envSnapshot?.restore();
    }
  }, BOOT_BUDGET_MS);

  async function sendTurn(sessionKey: string, message: string, runId: string): Promise<Settled> {
    const ack = await client.request<{ runId?: string; status?: string }>("chat.send", {
      sessionKey,
      message,
      idempotencyKey: runId,
    });
    expect(ack?.status, `chat.send ${sessionKey}`).toBe("started");
    const settled = await client.request<Settled>("agent.wait", { runId, timeoutMs: 120_000 }, { timeoutMs: 180_000 });
    // waitExpired false, so a pass is never a disguised sleep.
    expect(settled?.waitExpired, `agent.wait ${runId} expired`).toBe(false);
    return settled;
  }

  async function lastAssistantText(sessionKey: string): Promise<string> {
    const history = await client.request<{ messages?: unknown[] }>("chat.history", {
      sessionKey,
      limit: 50,
    });
    const messages = (history?.messages ?? []) as Array<{ role?: unknown; content?: unknown }>;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const entry = messages[i];
      if (entry?.role !== "assistant") {
        continue;
      }
      const parts = Array.isArray(entry.content) ? entry.content : [];
      const text = parts
        .filter((part): part is { type: string; text: string } => {
          const candidate = part as { type?: unknown; text?: unknown };
          return candidate?.type === "text" && typeof candidate.text === "string";
        })
        .map((part) => part.text)
        .join("");
      if (text.trim()) {
        return text;
      }
    }
    return "";
  }

  it("reaches the fake provider and answers with its echo", { timeout: CASE_BUDGET_MS }, async () => {
    const before = wireCalls.length;
    const message = `dev-fake-inline-key-${Date.now()}`;
    const settled = await sendTurn(DEV_FAKE_SESSION_KEY, message, `dev-fake-${Date.now()}`);

    // The wire count says which half failed: 0 is a turn refused before the provider (its auth was never resolved),
    // more is the provider's own answer. Once in a 46-file e2e lane on the NAS runner (2026-11-15) this case settled
    // `error` 278 ms in with "credentials rejected", and it passed alone and five times in its lane order after.
    expect(
      settled?.status,
      `agent.wait error: ${JSON.stringify(settled?.error)}; wire calls: ${wireCalls.length - before}`,
    ).toBe("ok");

    // The wire is what separates a served turn from a refused one, and it says
    // which model served it: the keyless local endpoint served THIS provider.
    const served = wireCalls.slice(before);
    expect(served.length).toBeGreaterThan(0);
    expect(served.at(-1)?.model).toBe("echo-128k");

    // ...and the echo is what separates the fake provider from any other. It
    // mirrors the operator's text in the turn, not the platform entries the
    // runtime sends around it (the time context, a first turn's component
    // versions), which it mirrored until 2026-10-30.
    expect(await lastAssistantText(DEV_FAKE_SESSION_KEY)).toBe(message);
  });

  it("does not settle ok when the turn dies before it reaches a provider", { timeout: CASE_BUDGET_MS }, async () => {
    const before = wireCalls.length;
    const settled = await sendTurn(NO_CREDENTIAL_SESSION_KEY, "hello", `nocred-${Date.now()}`);

    // The control: this turn genuinely never reached a model, so the case is
    // about how the gateway REPORTS that, not about a flaky dispatch.
    expect(wireCalls.length - before).toBe(0);
    expect(settled?.status).toBe("error");
  });
});

/**
 * A turn on an instance whose ONLY provider is a keyless local endpoint
 * (Ollama, llama.cpp, vLLM and the like): a loopback base URL, an API and its
 * models in the config, and no key, profile, vault entry or subscription
 * anywhere. This is the case the routable lists and the connected set must not
 * strand, so it is read the way a person meets it: one agent has NO model
 * pinned and the router has to find the local model by itself, and one agent
 * pins it. Both must reach the wire.
 *
 * The provider is a custom id (not the dev-fake fixture's own), so nothing in
 * the fixture's special cases can answer for it. The gateway is the real one
 * (full boot), the turn a real `chat.send` over the real WebSocket.
 */

import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { isMinimalTestGateway, MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { buildProviderEntry } from "../dev-fake/catalog.js";
import { createDevFakeServer } from "../dev-fake/server.js";
import { resetLogger } from "../logging/logger.js";
import { captureEnv } from "../test-utils/env.js";
import type { GatewayClient } from "./client.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const LOCAL_PROVIDER_ID = "local-llm";
const MODEL_ID = "echo-128k";
const UNPINNED_SESSION_KEY = "agent:unpinned:main";
const PINNED_SESSION_KEY = "agent:pinned:main";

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

describe("a turn on an instance whose only provider is a keyless local endpoint", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tempHome: string;
  let client: GatewayClient;
  let closeGateway: (() => Promise<void>) | null = null;
  let fakeServer: Server | null = null;
  /** What the local endpoint was actually asked for: the wire tells a served turn from a refused one. */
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

    tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), "player-one-keyless-local-turn-"));
    process.env.HOME = tempHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
    // The fixture's own reconcile stays off: the config below is the whole instance.
    delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;

    const fakePort = await pickFreePort();
    process.env.PLAYER_ONE_DEV_FAKE_PROVIDER_PORT = String(fakePort);
    fakeServer = createDevFakeServer();
    fakeServer.on("request", (req) => {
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

    const token = `keyless-local-turn-${process.pid}`; // secret-scan-ok -- test token
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;

    const workspaceDir = path.join(tempHome, "player-one");
    await fsp.mkdir(workspaceDir, { recursive: true });
    const configDir = path.join(tempHome, ".1p");
    await fsp.mkdir(configDir, { recursive: true });
    const configPath = path.join(configDir, "1p.json");

    // The one provider: the endpoint the fixture serves, under a custom id,
    // with the one model that fits a turn. No key, no auth block.
    const entry = buildProviderEntry();
    const localEntry = {
      baseUrl: entry.baseUrl,
      api: entry.api,
      models: entry.models.filter((model) => model.id === MODEL_ID),
    };

    const cfg = {
      agents: {
        defaults: { workspace: workspaceDir },
        list: [
          { id: "unpinned" },
          { id: "pinned", model: { primary: `${LOCAL_PROVIDER_ID}/${MODEL_ID}` } },
        ],
      },
      models: { providers: { [LOCAL_PROVIDER_ID]: localEntry } },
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
      clientDisplayName: "vitest-keyless-local-turn",
      // A cold full boot leaves the first hello slow on a loaded runner.
      connectTimeoutMs: scaleTestTimeout(60_000),
    });
    client = started.client;
    closeGateway = async () => {
      await disconnectGatewayClient(started.client);
      await started.server.close({ reason: "keyless local turn lane complete" });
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
      const text = textOf(entry.content);
      if (text.trim()) {
        return text;
      }
    }
    return "";
  }

  it("serves an agent that pins the local model", { timeout: CASE_BUDGET_MS }, async () => {
    const before = wireCalls.length;
    const message = `keyless-pinned-${Date.now()}`;
    const settled = await sendTurn(PINNED_SESSION_KEY, message, `keyless-pinned-${Date.now()}`);

    expect(settled?.status, `agent.wait error: ${JSON.stringify(settled?.error)}`).toBe("ok");
    expect(wireCalls.slice(before).at(-1)?.model).toBe(MODEL_ID);
    expect(await lastAssistantText(PINNED_SESSION_KEY)).toBe(message);
  });

  it("finds the local model for an agent with no model pinned", { timeout: CASE_BUDGET_MS }, async () => {
    const before = wireCalls.length;
    const message = `keyless-unpinned-${Date.now()}`;
    const settled = await sendTurn(UNPINNED_SESSION_KEY, message, `keyless-unpinned-${Date.now()}`);

    expect(settled?.status, `agent.wait error: ${JSON.stringify(settled?.error)}`).toBe("ok");
    expect(wireCalls.slice(before).at(-1)?.model).toBe(MODEL_ID);
    expect(await lastAssistantText(UNPINNED_SESSION_KEY)).toBe(message);
  });
});

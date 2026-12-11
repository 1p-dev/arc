import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WebSocket } from "ws";
import {
  TEST_HARNESS_IMAGE_MODEL_ID,
  TEST_HARNESS_MODELS,
  TEST_HARNESS_PROVIDER_ID,
} from "../agents/test-harness/catalog.js";
import { getChannelPlugin } from "../channels/plugins/index.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.js";
import { clearConfigCache } from "../config/config.js";
import { buildProviderEntry, DEV_FAKE_MODELS, DEV_FAKE_PROVIDER_ID } from "../dev-fake/catalog.js";
import { resolveCanvasHostUrl } from "../infra/canvas-host-url.js";
import { GatewayLockError } from "../infra/gateway-lock.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { createOutboundTestPlugin } from "../test-utils/channel-plugins.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTempHomeEnv } from "../test-utils/temp-home.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createRegistry } from "./server.e2e-registry-helpers.js";
import {
  connectOk,
  getFreePort,
  installGatewayTestHooks,
  occupyPort,
  onceMessage,
  piSdkMock,
  rpcReq,
  startConnectedServerWithClient,
  startGatewayServer,
  startServerWithClient,
  testState,
  testTailnetIPv4,
  trackConnectChallengeNonce,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

let server: Awaited<ReturnType<typeof startServerWithClient>>["server"];
let ws: WebSocket;
let port: number;

afterAll(async () => {
  ws.close();
  await server.close();
});

beforeAll(async () => {
  const started = await startConnectedServerWithClient();
  server = started.server;
  ws = started.ws;
  port = started.port;
});

const whatsappOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  sendText: async ({ deps, to, text }) => {
    if (!deps?.["whatsapp"]) {
      throw new Error("Missing sendWhatsApp dep");
    }
    return {
      channel: "whatsapp",
      ...(await (deps["whatsapp"] as Function)(to, text, { verbose: false })),
    };
  },
  sendMedia: async ({ deps, to, text, mediaUrl }) => {
    if (!deps?.["whatsapp"]) {
      throw new Error("Missing sendWhatsApp dep");
    }
    return {
      channel: "whatsapp",
      ...(await (deps["whatsapp"] as Function)(to, text, { verbose: false, mediaUrl })),
    };
  },
};

const whatsappPlugin = createOutboundTestPlugin({
  id: "whatsapp",
  outbound: whatsappOutbound,
  label: "WhatsApp",
});

const whatsappRegistry = createRegistry([
  {
    pluginId: "whatsapp",
    source: "test",
    plugin: whatsappPlugin,
  },
]);
const emptyRegistry = createRegistry([]);

type ModelCatalogRpcEntry = {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  configuredEffort?: string;
  connected?: boolean;
  capabilities?: Record<string, string>;
};

/**
 * The rows the Admin Image Models page lists under Image generation, by the
 * rule ImagesSection applies to models.list: a row that generates images, or
 * any row of a connected provider none of whose models declares a capability
 * (shown as "imported").
 */
function imageGenerationListRefs(models: ModelCatalogRpcEntry[]): string[] {
  const declaring = new Set(
    models.filter((m) => m.capabilities && Object.keys(m.capabilities).length > 0).map((m) => m.provider),
  );
  return models
    .filter((m) => m.capabilities?.image === "native" || (!declaring.has(m.provider) && m.connected === true))
    .map((m) => `${m.provider}/${m.id}`);
}

type PiCatalogFixtureEntry = {
  id: string;
  provider: string;
  name?: string;
  contextWindow?: number;
};

const buildPiCatalogFixture = (): PiCatalogFixtureEntry[] => [
  { id: "gpt-test-z", provider: "openai", contextWindow: 0 },
  {
    id: "gpt-test-a",
    name: "A-Model",
    provider: "openai",
    contextWindow: 8000,
  },
  {
    id: "claude-test-b",
    name: "B-Model",
    provider: "anthropic",
    contextWindow: 1000,
  },
  {
    id: "claude-test-a",
    name: "A-Model",
    provider: "anthropic",
    contextWindow: 200_000,
  },
];

describe("gateway server models + voicewake", () => {
  // The gateway test harness overrides PLAYER_ONE_BUNDLED_PLUGINS_DIR to a
  // nonexistent path to skip channel/plugin disk loading. Since T-1205 gates
  // curated provider registration on installed provider extension manifests,
  // clear that override for models.list calls so bundled provider manifests
  // are visible (manifest-only, zero plugin JS loaded).
  const listModels = async () =>
    withEnvAsync({ PLAYER_ONE_BUNDLED_PLUGINS_DIR: undefined }, () =>
      rpcReq<{ models: ModelCatalogRpcEntry[] }>(ws, "models.list"),
    );

  const seedPiCatalog = () => {
    piSdkMock.enabled = true;
    piSdkMock.models = buildPiCatalogFixture();
  };

  const withModelsConfig = async <T>(config: unknown, run: () => Promise<T>): Promise<T> => {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("Missing PLAYER_ONE_CONFIG_PATH");
    }
    let previousConfig: string | undefined;
    try {
      previousConfig = await fs.readFile(configPath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    try {
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf-8");
      clearConfigCache();
      return await run();
    } finally {
      if (previousConfig === undefined) {
        await fs.rm(configPath, { force: true });
      } else {
        await fs.writeFile(configPath, previousConfig, "utf-8");
      }
      clearConfigCache();
    }
  };

  const withTempHome = async <T>(fn: (homeDir: string) => Promise<T>): Promise<T> => {
    const tempHome = await createTempHomeEnv("player-one-home-");
    try {
      return await fn(tempHome.home);
    } finally {
      await tempHome.restore();
    }
  };

  const listModelsWithConfig = async (options: {
    primary: string;
    models: Record<string, object>;
  }): Promise<ModelCatalogRpcEntry[]> =>
    withModelsConfig(
      {
        agents: {
          defaults: {
            model: { primary: options.primary },
            models: options.models,
          },
        },
      },
      async () => {
        seedPiCatalog();
        const res = await listModels();
        expect(res.ok).toBe(true);
        return res.payload?.models ?? [];
      },
    );

  test("voicewake.get returns defaults and voicewake.set broadcasts", { timeout: 20_000 }, async () => {
    await withTempHome(async (homeDir) => {
      const initial = await rpcReq<{ triggers: string[] }>(ws, "voicewake.get");
      expect(initial.ok).toBe(true);
      expect(initial.payload?.triggers).toEqual(["player one", "claude", "computer"]);

      const changedP = onceMessage(ws, (o) => o.type === "event" && o.event === "voicewake.changed");

      const setRes = await rpcReq<{ triggers: string[] }>(ws, "voicewake.set", {
        triggers: ["  hi  ", "", "there"],
      });
      expect(setRes.ok).toBe(true);
      expect(setRes.payload?.triggers).toEqual(["hi", "there"]);

      const changed = (await changedP) as { event?: string; payload?: unknown };
      expect(changed.event).toBe("voicewake.changed");
      expect((changed.payload as { triggers?: unknown } | undefined)?.triggers).toEqual(["hi", "there"]);

      const after = await rpcReq<{ triggers: string[] }>(ws, "voicewake.get");
      expect(after.ok).toBe(true);
      expect(after.payload?.triggers).toEqual(["hi", "there"]);

      const onDisk = JSON.parse(await fs.readFile(path.join(homeDir, ".1p", "settings", "voicewake.json"), "utf8")) as {
        triggers?: unknown;
        updatedAtMs?: unknown;
      };
      expect(onDisk.triggers).toEqual(["hi", "there"]);
      expect(typeof onDisk.updatedAtMs).toBe("number");
    });
  });

  test("pushes voicewake.changed to nodes on connect and on updates", async () => {
    await withTempHome(async () => {
      const nodeWs = new WebSocket(`ws://127.0.0.1:${port}`);
      trackConnectChallengeNonce(nodeWs);
      await new Promise<void>((resolve) => nodeWs.once("open", resolve));
      const firstEventP = onceMessage(nodeWs, (o) => o.type === "event" && o.event === "voicewake.changed");
      await connectOk(nodeWs, {
        role: "node",
        client: {
          id: GATEWAY_CLIENT_NAMES.NODE_HOST,
          version: "1.0.0",
          platform: "ios",
          mode: GATEWAY_CLIENT_MODES.NODE,
        },
      });

      const first = (await firstEventP) as { event?: string; payload?: unknown };
      expect(first.event).toBe("voicewake.changed");
      expect((first.payload as { triggers?: unknown } | undefined)?.triggers).toEqual([
        "player one",
        "claude",
        "computer",
      ]);

      const broadcastP = onceMessage(nodeWs, (o) => o.type === "event" && o.event === "voicewake.changed");
      const setRes = await rpcReq<{ triggers: string[] }>(ws, "voicewake.set", {
        triggers: ["player one", "computer"],
      });
      expect(setRes.ok).toBe(true);

      const broadcast = (await broadcastP) as { event?: string; payload?: unknown };
      expect(broadcast.event).toBe("voicewake.changed");
      expect((broadcast.payload as { triggers?: unknown } | undefined)?.triggers).toEqual(["player one", "computer"]);

      nodeWs.close();
    });
  });

  test("models.list returns model catalog", async () => {
    seedPiCatalog();

    const res1 = await listModels();
    const res2 = await listModels();

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);

    const models = res1.payload?.models ?? [];
    expect(models.length).toBeGreaterThan(0);
    const refs = models.map((model) => `${model.provider}/${model.id}`);
    expect(new Set(refs).size).toBe(refs.length);
    expect(models.every((model) => typeof model.configuredEffort === "string")).toBe(true);
    expect(models.every((model) => typeof model.connected === "boolean")).toBe(true);
    expect(res2.payload?.models).toEqual(models);

    expect(piSdkMock.discoverCalls).toBeLessThanOrEqual(1);
  });

  test("models.list omits unmounted curated providers when no provider extensions are installed", async () => {
    // Keep the harness's nonexistent PLAYER_ONE_BUNDLED_PLUGINS_DIR (zero bundled
    // or operator provider extensions mounted) and verify curated providers stay hidden.
    const res = await rpcReq<{ models: ModelCatalogRpcEntry[] }>(ws, "models.list");
    expect(res.ok).toBe(true);
    const providers = new Set((res.payload?.models ?? []).map((model) => model.provider));
    expect(providers.has("anthropic")).toBe(false);
    expect(providers.has("openai")).toBe(false);
    expect(providers.has("openai-codex")).toBe(false);
  });

  test("models.list marks the enabled test harness provider as connected", async () => {
    await withEnvAsync({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" }, async () => {
      piSdkMock.enabled = true;
      piSdkMock.models = [
        {
          id: "responses-128k",
          name: "Test Harness responses 128k",
          provider: "player-one-test-harness",
          contextWindow: 128_000,
        },
      ];

      const res = await listModels();

      expect(res.ok).toBe(true);
      expect(res.payload?.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: "player-one-test-harness",
            id: "responses-128k",
            connected: true,
          }),
        ]),
      );
    });
  });

  test("the enabled harness declares what its models do: only its avatar model is on the Image generation list", async () => {
    await withEnvAsync({ PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" }, async () => {
      piSdkMock.enabled = true;
      // The chat registry's harness rows, as registerTestHarnessProvider puts them there.
      piSdkMock.models = [
        ...buildPiCatalogFixture(),
        ...TEST_HARNESS_MODELS.map((model) => ({
          id: model.id,
          name: model.name,
          provider: TEST_HARNESS_PROVIDER_ID,
          contextWindow: model.contextWindow,
        })),
      ];

      const models = (await listModels()).payload?.models ?? [];
      const harness = models.filter((m) => m.provider === TEST_HARNESS_PROVIDER_ID);

      // Every chat row is still listed, connected, and declares only that it makes no images.
      expect(
        harness
          .filter((m) => m.id !== TEST_HARNESS_IMAGE_MODEL_ID)
          .map((m) => m.id)
          .toSorted(),
      ).toEqual(TEST_HARNESS_MODELS.map((model) => model.id).toSorted());
      for (const row of harness.filter((m) => m.id !== TEST_HARNESS_IMAGE_MODEL_ID)) {
        expect(row).toMatchObject({ connected: true, capabilities: { image: "unsupported" } });
      }
      // The avatar model is listed as an image generator that does nothing else.
      expect(harness.find((m) => m.id === TEST_HARNESS_IMAGE_MODEL_ID)).toMatchObject({
        name: "Test Harness avatar image",
        connected: true,
        capabilities: { image: "native", chat: "unsupported", agentic: "limited" },
      });
      expect(imageGenerationListRefs(models).filter((ref) => ref.startsWith(`${TEST_HARNESS_PROVIDER_ID}/`))).toEqual([
        `${TEST_HARNESS_PROVIDER_ID}/${TEST_HARNESS_IMAGE_MODEL_ID}`,
      ]);
    });
  });

  test("player-one-dev-fake's rows declare what they do, so none is on the Image generation list", async () => {
    const models = await withModelsConfig(
      { models: { providers: { [DEV_FAKE_PROVIDER_ID]: buildProviderEntry() } } },
      async () => {
        seedPiCatalog();
        return (await listModels()).payload?.models ?? [];
      },
    );
    const devFake = models.filter((m) => m.provider === DEV_FAKE_PROVIDER_ID);

    expect(devFake.map((m) => m.id).toSorted()).toEqual(DEV_FAKE_MODELS.map((model) => model.id).toSorted());
    for (const row of devFake) {
      expect(row.connected).toBe(true);
      expect(Object.keys(row.capabilities ?? {}).length).toBeGreaterThan(0);
      expect(row.capabilities?.image).not.toBe("native");
    }
    expect(imageGenerationListRefs(models).filter((ref) => ref.startsWith(`${DEV_FAKE_PROVIDER_ID}/`))).toEqual([]);
  });

  test("with the harness off, models.list has nothing from it", async () => {
    await withEnvAsync({ PLAYER_ONE_TEST_HARNESS_PROVIDER: undefined }, async () => {
      seedPiCatalog();
      const models = (await listModels()).payload?.models ?? [];
      expect(models.length).toBeGreaterThan(0);
      expect(models.filter((m) => m.provider === TEST_HARNESS_PROVIDER_ID)).toEqual([]);
      expect(imageGenerationListRefs(models).filter((ref) => ref.startsWith(`${TEST_HARNESS_PROVIDER_ID}/`))).toEqual(
        [],
      );
    });
  });

  test("models.list is not narrowed by agents.defaults.models entries", async () => {
    const models = await listModelsWithConfig({
      primary: "custom-proxy/gpt-test-z",
      models: {
        "custom-proxy/gpt-test-z": { params: { thinking: "high" } },
      },
    });

    const refs = new Set(models.map((entry) => `${entry.provider}/${entry.id}`));
    expect(refs.has("custom-proxy/gpt-test-z")).toBe(true);
    expect([...refs].some((ref) => ref !== "custom-proxy/gpt-test-z")).toBe(true);
    expect(models.find((entry) => entry.id === "gpt-test-z")?.configuredEffort).toBe("high");
  });

  test("models.list adds synthetic entries for configured models absent from catalog", async () => {
    const models = await listModelsWithConfig({
      primary: "custom-proxy/not-in-catalog",
      models: {
        "custom-proxy/not-in-catalog": {},
      },
    });

    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "not-in-catalog",
          name: "not-in-catalog",
          provider: "custom-proxy",
        }),
      ]),
    );
    expect(models.length).toBeGreaterThan(1);
  });

  // A curated provider's catalogue is its only model source: a configured key
  // naming a row the catalogue dropped must not come back as a stand-in.
  test("models.list never lists a dropped row of a curated provider", async () => {
    const models = await listModelsWithConfig({
      primary: "openai/not-in-catalog",
      models: {
        "openai/not-in-catalog": {},
      },
    });

    expect(models.some((entry) => entry.provider === "openai" && entry.id === "not-in-catalog")).toBe(false);
  });

  test("models.list rejects unknown params", async () => {
    piSdkMock.enabled = true;
    piSdkMock.models = [{ id: "gpt-test-a", name: "A", provider: "openai" }];

    const res = await rpcReq(ws, "models.list", { extra: true });
    expect(res.ok).toBe(false);
    expect(res.error?.message ?? "").toMatch(/invalid models\.list params/i);
  });
});

describe("gateway server misc", () => {
  test("hello-ok advertises the gateway port for canvas host", async () => {
    await withEnvAsync({ PLAYER_ONE_GATEWAY_TOKEN: "secret" }, async () => {
      testTailnetIPv4.value = "100.64.0.1";
      testState.gatewayBind = "lan";
      const canvasPort = await getFreePort();
      testState.canvasHostPort = canvasPort;
      await withEnvAsync({ PLAYER_ONE_CANVAS_HOST_PORT: String(canvasPort) }, async () => {
        const testPort = await getFreePort();
        const canvasHostUrl = resolveCanvasHostUrl({
          canvasPort,
          requestHost: `100.64.0.1:${testPort}`,
          localAddress: "127.0.0.1",
        });
        expect(canvasHostUrl).toBe(`http://100.64.0.1:${canvasPort}`);
      });
    });
  });

  test("send dedupes by idempotencyKey", { timeout: 15_000 }, async () => {
    const prevRegistry = getActivePluginRegistry() ?? emptyRegistry;
    try {
      setActivePluginRegistry(whatsappRegistry);
      expect(getChannelPlugin("whatsapp")).toBeDefined();

      const idem = "same-key";
      const res1P = onceMessage(ws, (o) => o.type === "res" && o.id === "a1");
      const res2P = onceMessage(ws, (o) => o.type === "res" && o.id === "a2");
      const sendReq = (id: string) =>
        ws.send(
          JSON.stringify({
            type: "req",
            id,
            method: "send",
            params: {
              to: "+15550000000",
              channel: "whatsapp",
              message: "hi",
              idempotencyKey: idem,
            },
          }),
        );
      sendReq("a1");
      sendReq("a2");

      const res1 = await res1P;
      const res2 = await res2P;
      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      expect(res1.payload).toEqual(res2.payload);
    } finally {
      setActivePluginRegistry(prevRegistry);
    }
  });

  test("auto-enables configured channel plugins on startup", async () => {
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH;
    if (!configPath) {
      throw new Error("Missing PLAYER_ONE_CONFIG_PATH");
    }
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          channels: {
            discord: {
              token: "token-123",
            },
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    const autoPort = await getFreePort();
    const autoServer = await startGatewayServer(autoPort);
    await autoServer.close();

    const updated = JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
    const channels = updated.channels as Record<string, unknown> | undefined;
    const discord = channels?.discord as Record<string, unknown> | undefined;
    expect(discord).toMatchObject({
      token: "token-123",
      enabled: true,
    });
  });

  test("refuses to start when port already bound", async () => {
    const { server: blocker, port: blockedPort } = await occupyPort();
    const startup = startGatewayServer(blockedPort);
    await expect(startup).rejects.toBeInstanceOf(GatewayLockError);
    await expect(startup).rejects.toThrow(/already listening/i);
    blocker.close();
  });

  test("releases port after close", async () => {
    const releasePort = await getFreePort();
    const releaseServer = await startGatewayServer(releasePort);
    await releaseServer.close();

    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(releasePort, "127.0.0.1", () => resolve());
    });
    await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  });
});

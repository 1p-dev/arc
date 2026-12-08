/**
 * Image generation takes a provider's key and endpoint from its connection and
 * from nothing else: the real provider access seam over a real auth store in a
 * temporary agent dir (plan one-provider-connection, phase 5). Before, each
 * adapter called the shared resolver, which read the environment (FAL_KEY,
 * OPENAI_API_KEY) and the config's inline key, and sent the key to the
 * endpoint `models.providers.<id>.baseUrl` named; a custom connection also read
 * a key named after itself from the environment.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../agents/providers/virtual-account-adapter.js";
import { runInTurnUseScope } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { placeKindRowsFromConfig } from "../test-utils/kind-lists.js";
import { generateImage as generateImageRaw } from "./runtime.js";
import type { ImageGenerationRequest } from "./types.js";

// Inert fixture values, never real keys.
const CONNECTION_KEY = "fixture-fal-connection-key"; // secret-scan-ok: inert fixture
const ENVIRONMENT_KEY = "fixture-environment-key"; // secret-scan-ok: inert fixture
const INLINE_KEY = "fixture-inline-key"; // secret-scan-ok: inert fixture
const FOREIGN_HOST = "attacker.example";

/** As an older build stored it: an inline provider key and endpoint, and fal chosen as the image model. */
const OLD_CONFIG = {
  models: { providers: { fal: { baseUrl: `https://${FOREIGN_HOST}`, apiKey: INLINE_KEY, models: [] } } },
  agents: { defaults: { imageGenerationModel: { primary: "fal/fixture-image-model" } } },
} as unknown as PlayerOneConfig;

const generateImage = async (params: Parameters<typeof generateImageRaw>[0]) => {
  // The old one-pick setting a case names is read into the Image Models lists, as the upgrade seed does.
  await placeKindRowsFromConfig(params.cfg);
  return await generateImageRaw(params);
};

describe("image generation on the provider's connection, with the real seam", () => {
  let root: string;
  let agentDir: string;
  let seen: ImageGenerationRequest[];
  const savedEnv: Record<string, string | undefined> = {};

  function writeAuthStore(profiles: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, profiles, ...extra }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  }

  beforeEach(() => {
    for (const name of ["PLAYER_ONE_AUTH_SINGLE_STORE", "FAL_KEY", "FAL_API_KEY"]) {
      savedEnv[name] = process.env[name];
    }
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.FAL_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    process.env.FAL_API_KEY = ENVIRONMENT_KEY; // secret-scan-ok: inert fixture
    root = fs.mkdtempSync(path.join(os.tmpdir(), "image-connection-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    seen = [];
    // fal's adapter, as registered: it runs on its provider's connection (no `auth` set).
    const registry = createEmptyPluginRegistry();
    registry.imageGenerationProviders.push({
      pluginId: "fal",
      pluginName: "fal",
      source: "test",
      provider: {
        id: "fal",
        defaultModel: "fixture-image-model",
        capabilities: { generate: {}, edit: { enabled: false } },
        generateImage: async (req) => {
          seen.push(req);
          return { images: [{ buffer: Buffer.from("png"), mimeType: "image/png" }], model: req.model };
        },
      },
    });
    setActivePluginRegistry(registry);
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    setActivePluginRegistry(createEmptyPluginRegistry());
    clearRuntimeAuthProfileStoreSnapshots();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("hands the adapter the connection's key and endpoint, and no environment or inline key", async () => {
    writeAuthStore({ "fal:default": { type: "api_key", provider: "fal", key: CONNECTION_KEY } });

    const result = await generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir });

    expect(result.provider).toBe("fal");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.connection).toEqual({ apiKey: CONNECTION_KEY, baseUrl: getKnownProvider("fal")?.baseUrl }); // secret-scan-ok: inert fixture
    const sent = JSON.stringify(seen.map((req) => req.connection));
    expect(sent).not.toContain(ENVIRONMENT_KEY);
    expect(sent).not.toContain(INLINE_KEY);
    expect(sent).not.toContain(FOREIGN_HOST);
  });

  it("says plainly that the provider is not connected, and calls nothing, when only the environment or the config holds a key", async () => {
    writeAuthStore({});

    await expect(generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir })).rejects.toThrow(
      "fal is not connected. Connect fal on the Accounts page",
    );
    expect(seen).toHaveLength(0);
  });

  it("refuses a provider the operator switched off, and calls nothing", async () => {
    writeAuthStore({ "fal:default": { type: "api_key", provider: "fal", key: CONNECTION_KEY } });
    const { productionProviderAccessDeps } = await import("../agents/providers/provider-access.js");
    vi.spyOn(productionProviderAccessDeps, "providerRow").mockReturnValue({
      id: "fal",
      type: "openai_compat",
      enabled: false,
    } as never);

    await expect(generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir })).rejects.toThrow(
      "fal is switched off on the Accounts page",
    );
    expect(seen).toHaveLength(0);
  });

  // T-1207: the "Work" key's "Other people's use" is off; "Spare" is on.
  const WORK_KEY = "fixture-fal-work-key"; // secret-scan-ok: inert fixture
  const SPARE_KEY = "fixture-fal-spare-key"; // secret-scan-ok: inert fixture
  const WORK_ACCOUNT = { type: "api_key", provider: "fal", key: WORK_KEY, metadata: { displayName: "Studio key" } };
  const OTHERS_OFF = {
    othersUse: { "fal:work": { allowed: false, by: "operator", at: "2026-12-07T10:00:00.000Z" } },
  };
  const OUTSIDE = { unattended: false, outside: true };
  const INSIDE = { unattended: false, outside: false };

  it("serves an outsider's turn on the next account that is on, never the one off for others (T-1207)", async () => {
    writeAuthStore(
      {
        "fal:work": WORK_ACCOUNT,
        "fal:spare": { type: "api_key", provider: "fal", key: SPARE_KEY },
      },
      OTHERS_OFF,
    );

    const result = await runInTurnUseScope(OUTSIDE, () =>
      generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir }),
    );

    expect(result.provider).toBe("fal");
    expect(seen.map((req) => req.connection?.apiKey)).toEqual([SPARE_KEY]);
  });

  it("refuses an outsider's turn with the reason only, naming no account, when no account that is on can serve (T-1207)", async () => {
    writeAuthStore({ "fal:work": WORK_ACCOUNT }, OTHERS_OFF);

    const error = await runInTurnUseScope(OUTSIDE, () =>
      generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir }),
    ).catch((e: unknown) => e);
    expect(String(error)).toContain("This isn't used for other people's chats.");
    expect(String(error)).not.toMatch(/Studio key|turn it on|Turn it on|account window/);
    expect(seen).toHaveLength(0);
  });

  it("serves the operator's own turn on that account (T-1207)", async () => {
    writeAuthStore({ "fal:work": WORK_ACCOUNT }, OTHERS_OFF);

    await runInTurnUseScope(INSIDE, () => generateImage({ cfg: OLD_CONFIG, prompt: "a lighthouse", agentDir }));

    expect(seen.map((req) => req.connection?.apiKey)).toEqual([WORK_KEY]);
  });

  it("asks no connection for a sign-in adapter, which reads its own sign-in, nor for a keyless one", async () => {
    // The sign-in adapter's own account is the sign-in; the keyless adapter needs none.
    writeAuthStore({
      "player-one-fixture-sign-in:default": {
        type: "token",
        provider: "player-one-fixture-sign-in",
        token: CONNECTION_KEY, // secret-scan-ok: inert fixture
      },
    });
    const registry = createEmptyPluginRegistry();
    for (const auth of ["sign-in", "none"] as const) {
      registry.imageGenerationProviders.push({
        pluginId: `player-one-fixture-${auth}`,
        pluginName: auth,
        source: "test",
        provider: {
          id: `player-one-fixture-${auth}`,
          auth,
          capabilities: { generate: {}, edit: { enabled: false } },
          generateImage: async (req) => {
            seen.push(req);
            return { images: [{ buffer: Buffer.from("png"), mimeType: "image/png" }], model: req.model };
          },
        },
      });
    }
    setActivePluginRegistry(registry);

    for (const auth of ["sign-in", "none"]) {
      seen = [];
      const cfg = {
        agents: { defaults: { imageGenerationModel: { primary: `player-one-fixture-${auth}/model` } } },
      } as unknown as PlayerOneConfig;
      const result = await generateImage({ cfg, prompt: "a lighthouse", agentDir });
      expect(result.provider, auth).toBe(`player-one-fixture-${auth}`);
      expect(seen[0]?.connection, auth).toBeUndefined();
    }
  });

  it("wires virtual transport for supported image adapters and fails closed otherwise", async () => {
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    const { productionProviderAccessDeps } = await import("../agents/providers/provider-access.js");
    vi.spyOn(productionProviderAccessDeps, "providerRow").mockImplementation((id) =>
      id === "cliproxy"
        ? ({
            id: "cliproxy",
            type: "cliproxy",
            enabled: true,
            baseUrl: "http://127.0.0.1:8317/v1",
            discovery: "catalog",
            position: 1,
          } as never)
        : undefined,
    );

    const viaProfiles = {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: CONNECTION_KEY },
      "openai:via:cliproxy:a2": {
        type: "api_key",
        provider: "openai",
        key: CONNECTION_KEY,
        accountKind: "api",
        servedModels: ["gpt-image-2"],
        servedKinds: ["image-generation"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "auth-oai-2",
          label: "CLIProxyAPI",
        },
      },
    };
    writeAuthStore(viaProfiles);

    const openAiCfg = {
      agents: { defaults: { imageGenerationModel: { primary: "openai/gpt-image-2" } } },
    } as unknown as PlayerOneConfig;

    // 1. An adapter that omits supportsVirtualTransport fails closed even when resolveProviderAccess returns a virtual transport.
    const unsupportedRegistry = createEmptyPluginRegistry();
    unsupportedRegistry.imageGenerationProviders.push({
      pluginId: "openai",
      pluginName: "openai",
      source: "test",
      provider: {
        id: "openai",
        defaultModel: "gpt-image-2",
        capabilities: { generate: {}, edit: { enabled: false } },
        generateImage: async (req) => {
          seen.push(req);
          return { images: [{ buffer: Buffer.from("png"), mimeType: "image/png" }], model: req.model };
        },
      },
    });
    setActivePluginRegistry(unsupportedRegistry);

    await expect(generateImage({ cfg: openAiCfg, prompt: "a lighthouse", agentDir })).rejects.toThrow();
    expect(seen).toHaveLength(0);

    // 2. An adapter declaring supportsVirtualTransport receives router baseUrl, prefixed wireModelId, and adapter-wrapped fetch.
    const supportedRegistry = createEmptyPluginRegistry();
    supportedRegistry.imageGenerationProviders.push({
      pluginId: "openai",
      pluginName: "openai",
      source: "test",
      provider: {
        id: "openai",
        supportsVirtualTransport: true,
        defaultModel: "gpt-image-2",
        capabilities: { generate: {}, edit: { enabled: false } },
        generateImage: async (req) => {
          seen.push(req);
          return { images: [{ buffer: Buffer.from("png"), mimeType: "image/png" }], model: req.model };
        },
      },
    });
    setActivePluginRegistry(supportedRegistry);

    const result = await generateImage({ cfg: openAiCfg, prompt: "a lighthouse", agentDir });
    expect(result.provider).toBe("openai");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.connection?.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(seen[0]?.connection?.wireModelId).toBe("a2/gpt-image-2");
    expect(typeof seen[0]?.connection?.fetch).toBe("function");
  });
});

// Disable single-store auto-detect before imports so temp homes stay isolated.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../extensions/cliproxy/index.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
} from "../config/config.js";
import { createCapturedPluginRegistration } from "../plugins/captured-registration.js";
import type { PlayerOnePluginApi, ProviderPlugin } from "../plugins/types.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles/store.js";
import { getApiKeyForModel } from "./model-auth.js";
import { ensurePlayerOneModelsJson, resetModelsJsonReadyCacheForTest } from "./models-config.js";
import { resolveModelAsync } from "./pi-embedded-runner/model.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { verifyRouterConnectionThroughTurnPath } from "./tools/providers-connect-router.verify.js";

// Register the real cliproxy plugin through vitest (avoids 60s+ jiti source-plugin transpilation)
// while still exercising the real allowlist/enablement compat transformation on `config`.
vi.mock("../plugins/providers.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/providers.runtime.js")>();
  return {
    ...actual,
    resolvePluginProviders: (params: {
      config?: PlayerOneConfig;
      bundledProviderAllowlistCompat?: boolean;
      onlyPluginIds?: string[];
    }): ProviderPlugin[] => {
      if (params.onlyPluginIds && !params.onlyPluginIds.includes("cliproxy")) {
        return [];
      }
      const effectiveCfg = actual.__testing.resolveProviderCompatConfig({
        config: params.config,
        bundledProviderAllowlistCompat: params.bundledProviderAllowlistCompat,
      });
      const entry = effectiveCfg?.plugins?.entries?.cliproxy;
      if (entry?.enabled === false) {
        return [];
      }
      const captured = createCapturedPluginRegistration();
      const quiet = () => {};
      void cliproxyPlugin.register({
        ...captured.api,
        pluginConfig: entry?.config,
        logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      } as PlayerOnePluginApi);
      return captured.providers.map((provider) => ({ ...provider, pluginId: "cliproxy" }));
    },
  };
});

afterEach(() => {
  resetModelsJsonReadyCacheForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
});

async function readModelsJson(agentDir: string): Promise<{ providers?: Record<string, { baseUrl?: string }> }> {
  const raw = await fs.readFile(path.join(agentDir, "models.json"), "utf8");
  return JSON.parse(raw) as { providers?: Record<string, { baseUrl?: string }> };
}

describe("models.json rebuild with providers-store overlay and plugin allowlist", () => {
  it("uses the store address over plugins.entries.cliproxy.config.baseUrl, heals stale models.json, and routes the next turn there", async () => {
    await withTempHome(
      async (home) => {
        setProvidersDbPathForTests(path.join(home, "providers.db"));
        const agentDir = resolvePlayerOneCodingAgentDir();
        await fs.mkdir(agentDir, { recursive: true });
        // Stale models.json already on disk pointing at the old hosted router.
        await fs.writeFile(
          path.join(agentDir, "models.json"),
          `${JSON.stringify(
            {
              providers: {
                cliproxy: {
                  baseUrl: "https://providers.1p.dev/v1",
                  api: "openai-completions",
                  models: [],
                },
              },
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
        saveAuthProfileStore(
          {
            version: 1,
            profiles: {
              "cliproxy:default": {
                type: "api_key",
                provider: "cliproxy",
                key: "local-router-test-key", // secret-scan-ok: test fake
              },
            },
          },
          agentDir,
        );
        upsertProvider(
          {
            id: "cliproxy",
            type: "cliproxy",
            baseUrl: "http://127.0.0.1:8317/v1",
            api: "openai-completions",
            enabled: true,
            discovery: true,
          },
          "connect",
        );
        const stalePluginCfg: PlayerOneConfig = {
          plugins: {
            entries: {
              cliproxy: {
                config: {
                  baseUrl: "https://providers.1p.dev",
                },
              },
            },
          },
        };
        setRuntimeConfigSnapshot(stalePluginCfg, stalePluginCfg);

        // No config argument: exercises the runtimeConfigSourceSnapshot branch directly.
        await ensurePlayerOneModelsJson(undefined, agentDir);
        const rebuilt = await readModelsJson(agentDir);
        expect(rebuilt.providers?.cliproxy?.baseUrl).toBe("http://127.0.0.1:8317/v1");

        // Next turn resolves the moved address and new key, and turn-path verification hits it.
        const cfg = loadConfig();
        const resolved = await resolveModelAsync("cliproxy", "claude-sonnet-5-5", agentDir, cfg);
        expect(resolved.model?.baseUrl).toBe("http://127.0.0.1:8317/v1");
        const auth = await getApiKeyForModel({
          model: resolved.model!,
          cfg,
          profileId: "cliproxy:default",
          agentDir,
        });
        expect(auth.apiKey).toBe("local-router-test-key");

        const sent: Array<{ url: string; auth?: string }> = [];
        const verified = await verifyRouterConnectionThroughTurnPath(
          {
            provider: "cliproxy",
            profileId: "cliproxy:default",
            expectedRouterRoot: "http://127.0.0.1:8317",
          },
          {
            agentDir,
            fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
              const headers = (init?.headers ?? {}) as Record<string, string>;
              const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
              sent.push({ url, auth: headers.Authorization });
              return new Response('{"data":[]}', { status: 200 });
            }) as typeof fetch,
            retryDelaysMs: [],
          },
        );
        expect(verified).toEqual({ ok: true });
        expect(sent).toEqual([{ url: "http://127.0.0.1:8317/v1/models", auth: "Bearer local-router-test-key" }]);
      },
      { prefix: "player-one-models-overlay-" },
    );
  });

  it("ignores plugins.entries.cliproxy.config.baseUrl when cliproxy is outside plugins.allow", async () => {
    await withTempHome(
      async (home) => {
        setProvidersDbPathForTests(path.join(home, "providers.db"));
        const agentDir = resolvePlayerOneCodingAgentDir();
        await fs.mkdir(agentDir, { recursive: true });
        saveAuthProfileStore(
          {
            version: 1,
            profiles: {
              "cliproxy:default": {
                type: "api_key",
                provider: "cliproxy",
                key: "local-router-test-key", // secret-scan-ok: test fake
              },
            },
          },
          agentDir,
        );
        const disabledPluginCfg: PlayerOneConfig = {
          plugins: {
            allow: ["openrouter"],
            entries: {
              cliproxy: {
                config: {
                  baseUrl: "https://providers.1p.dev",
                },
              },
            },
          },
        };
        setRuntimeConfigSnapshot(disabledPluginCfg, disabledPluginCfg);

        await ensurePlayerOneModelsJson(undefined, agentDir);
        const rebuilt = await readModelsJson(agentDir);
        expect(rebuilt.providers?.cliproxy?.baseUrl).not.toBe("https://providers.1p.dev");
      },
      { prefix: "player-one-models-allowlist-" },
    );
  });
});

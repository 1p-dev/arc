import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import openAICodexPlugin from "../../../extensions/openai-codex/index.js";
import { realCatalogue } from "../../../test/helpers/models.js";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { createCapturedPluginRegistration } from "../../test-utils/plugin-registration.js";
import { createProviderUsageFetch, makeResponse } from "../../test-utils/provider-usage-fetch.js";
import type { PlayerOnePluginApi, ProviderPlugin } from "../types.js";
import type { ProviderRuntimeModel } from "../types.js";
import { requireProviderContractProvider as requireBundledProviderContractProvider } from "./registry.js";

const CONTRACT_SETUP_TIMEOUT_MS = 300_000;

const getOAuthApiKeyMock = vi.hoisted(() => vi.fn());
const getOAuthProvidersMock = vi.hoisted(() =>
  vi.fn(() => [
    { id: "anthropic", envApiKey: "ANTHROPIC_API_KEY", oauthTokenEnv: "ANTHROPIC_OAUTH_TOKEN" }, // pragma: allowlist secret
    { id: "google", envApiKey: "GOOGLE_API_KEY", oauthTokenEnv: "GOOGLE_OAUTH_TOKEN" }, // pragma: allowlist secret
    { id: "openai-codex", envApiKey: "OPENAI_API_KEY", oauthTokenEnv: "OPENAI_OAUTH_TOKEN" }, // pragma: allowlist secret
  ]),
);

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthApiKey: getOAuthApiKeyMock,
    getOAuthProviders: getOAuthProvidersMock,
  };
});

function createModel(overrides: Partial<ProviderRuntimeModel> & Pick<ProviderRuntimeModel, "id">) {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    api: overrides.api ?? "openai-responses",
    provider: overrides.provider ?? "demo",
    baseUrl: overrides.baseUrl ?? "https://api.example.com/v1",
    reasoning: overrides.reasoning ?? true,
    input: overrides.input ?? ["text"],
    cost: overrides.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: overrides.contextWindow ?? 200_000,
    maxTokens: overrides.maxTokens ?? 8_192,
  } satisfies ProviderRuntimeModel;
}

function registerProviders(...plugins: Array<{ register(api: PlayerOnePluginApi): void }>) {
  const captured = createCapturedPluginRegistration();
  for (const plugin of plugins) {
    plugin.register(captured.api);
  }
  return captured.providers;
}

function requireProvider(providers: ProviderPlugin[], providerId: string) {
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) {
    throw new Error(`provider ${providerId} missing`);
  }
  return provider;
}

function requireProviderContractProvider(providerId: string): ProviderPlugin {
  if (providerId === "openai-codex") {
    return requireProvider(registerProviders(openAICodexPlugin), providerId);
  }
  return requireBundledProviderContractProvider(providerId);
}

describe("provider runtime contract", () => {
  beforeEach(() => {
    getOAuthApiKeyMock.mockReset();
    getOAuthProvidersMock.mockClear();
  }, CONTRACT_SETUP_TIMEOUT_MS);

  describe("anthropic", () => {
    // The curated catalogue is anthropic's only model source: no forward-compat
    // shim clones a template for an id the catalogue does not list (2026-09-24).
    it("resolves no dynamic model: the catalogue is its only model source", () => {
      const provider = requireProviderContractProvider("anthropic");
      expect(provider.resolveDynamicModel).toBeUndefined();
      expect(provider.isModernModelRef).toBeUndefined();
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("owns usage auth resolution", async () => {
      const provider = requireProviderContractProvider("anthropic");
      await expect(
        provider.resolveUsageAuth?.({
          config: {} as never,
          env: {} as NodeJS.ProcessEnv,
          provider: "anthropic",
          resolveApiKeyFromConfigAndStore: () => undefined,
          resolveOAuthToken: async () => ({
            token: "anthropic-oauth-token",
          }),
        }),
      ).resolves.toEqual({
        token: "anthropic-oauth-token",
      });
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "names Claude Code as its own family's harness, whose pool its plan accounts join by themselves",
      () => {
        expect(requireProviderContractProvider("anthropic").familyHarnesses).toEqual(["claude"]);
      },
    );

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "owns strict Messages forwarding and OAuth wire shaping",
      () => {
        const provider = requireProviderContractProvider("anthropic");
        expect(provider.messagesForward).toBeDefined();
        const model = createModel({
          id: "claude-sonnet-4-6",
          provider: "anthropic",
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
        });
        expect(provider.messagesForward?.forwards({ model, route: "messages" })).toBe(true);
        expect(
          provider.messagesForward?.requestHeaders?.({
            model,
            credential: "sk-ant-oat01-contract", // secret-scan-ok: test fixture
            route: "messages",
            headers: {},
            callerHeaders: {},
          }),
        ).toMatchObject({
          authHeader: "authorization-bearer",
          headers: {
            "x-app": "cli",
          },
        });
      },
    );

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("owns reading a usage limit off a refusal", () => {
      const provider = requireProviderContractProvider("anthropic");
      const now = Date.UTC(2026, 10, 17, 12, 0, 0);
      const reset = now + 3 * 60 * 60 * 1000;
      expect(
        provider.readAccountLimit?.({
          provider: "anthropic",
          status: 429,
          headers: new Headers({
            "anthropic-ratelimit-unified-status": "rejected",
            "anthropic-ratelimit-unified-representative-claim": "five_hour",
            "anthropic-ratelimit-unified-reset": String(reset / 1000),
          }),
          body: "{}",
          now,
        }),
      ).toEqual({ kind: "account", until: reset, reason: "5h-limit" });
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("owns auth doctor hint generation", () => {
      const provider = requireProviderContractProvider("anthropic");
      const hint = provider.buildAuthDoctorHint?.({
        provider: "anthropic",
        profileId: "anthropic:default",
        config: {
          auth: {
            profiles: {
              "anthropic:default": {
                provider: "anthropic",
                mode: "oauth",
              },
            },
          },
        } as never,
        store: {
          version: 1,
          profiles: {
            "anthropic:oauth-user@example.com": {
              type: "oauth",
              provider: "anthropic",
              access: "oauth-access",
              refresh: "oauth-refresh",
              expires: Date.now() + 60_000,
            },
          },
        },
      });

      expect(hint).toContain("suggested profile: anthropic:oauth-user@example.com");
      // d3c7a1d31 replaced the `1p doctor --yes` remedy (doctor is
      // disabled) with the remedy that still exists. The hint must still name
      // one.
      expect(hint).toContain("Fix: check the auth profile config, then restart the gateway.");
    });

    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("owns usage snapshot fetching", async () => {
      const provider = requireProviderContractProvider("anthropic");
      const mockFetch = createProviderUsageFetch(async (url) => {
        if (url.includes("api.anthropic.com/api/oauth/usage")) {
          return makeResponse(200, {
            five_hour: { utilization: 20, resets_at: "2026-01-07T01:00:00Z" },
            seven_day: { utilization: 35, resets_at: "2026-01-09T01:00:00Z" },
          });
        }
        return makeResponse(404, "not found");
      });

      await expect(
        provider.fetchUsageSnapshot?.({
          config: {} as never,
          env: {} as NodeJS.ProcessEnv,
          provider: "anthropic",
          token: "anthropic-oauth-token",
          timeoutMs: 5_000,
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
      ).resolves.toEqual({
        provider: "anthropic",
        displayName: "Claude",
        windows: [
          { label: "5h", usedPercent: 20, resetAt: Date.parse("2026-01-07T01:00:00Z") },
          { label: "Week", usedPercent: 35, resetAt: Date.parse("2026-01-09T01:00:00Z") },
        ],
      });
    });
  });

  describe("github-copilot", () => {
    // The curated catalogue is the only model source: no catch-all makes a
    // model for an id it does not list, and xhigh comes from the rows' effort.
    it("resolves no dynamic model and claims no xhigh of its own", () => {
      const provider = requireProviderContractProvider("github-copilot");
      expect(provider.resolveDynamicModel).toBeUndefined();
      expect(provider.supportsXHighThinking).toBeUndefined();
    });

    it("leaves Copilot's request facts to the API registry's seam, which every path passes", () => {
      // Its host, integration header and Chat Completions compat are applied at `agents/pi-api-registry.ts`
      // (`providers/provider-dispatch.ts`), so Arc's endpoint, which loads no provider plugin, sends them too (security
      // review of lane O, finding 1); the plugin no longer rewrites the model itself.
      const provider = requireProviderContractProvider("github-copilot");
      expect(provider.normalizeResolvedModel).toBeUndefined();
      expect(provider.prepareRuntimeAuth).toBeTypeOf("function");
    });
  });

  describe("google", () => {
    // The curated catalogue is the only model source (2026-09-24): no shim
    // clones a template for an id it does not list.
    it("resolves no dynamic model and keeps no modern-model hook", () => {
      const provider = requireProviderContractProvider("google");
      expect(provider.resolveDynamicModel).toBeUndefined();
      expect(provider.isModernModelRef).toBeUndefined();
    });
  });

  describe("openai", () => {
    // The curated catalogue is openai's only model source (2026-09-24).
    it("resolves no dynamic model: the catalogue is its only model source", () => {
      expect(requireProviderContractProvider("openai").resolveDynamicModel).toBeUndefined();
    });

    it("owns direct openai transport normalization", () => {
      const provider = requireProviderContractProvider("openai");
      expect(
        provider.normalizeResolvedModel?.({
          provider: "openai",
          modelId: "gpt-5.4",
          model: createModel({
            id: "gpt-5.4",
            provider: "openai",
            api: "openai-completions",
            baseUrl: "https://api.openai.com/v1",
            input: ["text", "image"],
            contextWindow: 1_050_000,
            maxTokens: 128_000,
          }),
        }),
      ).toMatchObject({
        api: "openai-responses",
      });
    });
  });

  describe("xai", () => {
    // The curated catalogue is xai's only model source (2026-09-24): a dynamic
    // model is built only for a catalogue row, and the live filter asks the
    // catalogue, so xai has no modern-model hook.
    it("resolves a dynamic model only for a catalogue row", () => {
      const provider = requireProviderContractProvider("xai");
      const recommended = realCatalogue.recommended("xai");
      const resolve = (modelId: string) =>
        provider.resolveDynamicModel?.({
          provider: "xai",
          modelId,
          modelRegistry: {
            find: () => null,
          } as never,
          providerConfig: {
            api: "openai-completions",
            baseUrl: "https://api.x.ai/v1",
          },
        });

      expect(resolve(recommended.id)).toMatchObject({
        id: recommended.id,
        provider: "xai",
        api: "openai-completions",
        baseUrl: "https://api.x.ai/v1",
        contextWindow: recommended.row.contextWindow,
      });
      expect(resolve(realCatalogue.superseded("xai").id)).toBeUndefined();
      expect(provider.isModernModelRef).toBeUndefined();
    });

    it("owns direct xai compat flags on resolved models", () => {
      const provider = requireProviderContractProvider("xai");
      const { id } = realCatalogue.recommended("xai");

      expect(
        provider.normalizeResolvedModel?.({
          provider: "xai",
          modelId: id,
          model: createModel({
            id,
            provider: "xai",
            api: "openai-completions",
            baseUrl: "https://api.x.ai/v1",
          }),
        } as never),
      ).toMatchObject({
        compat: {
          toolSchemaProfile: "xai",
          nativeWebSearchTool: true,
          toolCallArgumentsEncoding: "html-entities",
        },
      });
    });

    it("owns the sign-in's usage snapshot: the Grok CLI billing read", async () => {
      const provider = requireProviderContractProvider("xai");
      const mockFetch = createProviderUsageFetch(async (url, init) => {
        if (url === "https://cli-chat-proxy.grok.com/v1/billing?format=credits") {
          expect(new Headers(init?.headers).get("x-xai-token-auth")).toBe("xai-grok-cli");
          return makeResponse(200, {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { start: "2026-11-10T00:00:00Z", end: "2026-11-17T00:00:00Z" },
            },
          });
        }
        return makeResponse(404, "not found");
      });

      await expect(
        provider.fetchUsageSnapshot?.({
          config: {} as never,
          env: {} as NodeJS.ProcessEnv,
          provider: "xai",
          token: "grok-sign-in",
          timeoutMs: 5_000,
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
      ).resolves.toEqual({
        provider: "xai",
        displayName: "xAI",
        windows: [{ label: "Week", usedPercent: 40, resetAt: Date.parse("2026-11-17T00:00:00Z") }],
      });
    });
  });

  describe("openrouter", () => {
    it("owns xai downstream compat flags for x-ai routed models", () => {
      const provider = requireProviderContractProvider("openrouter");
      expect(
        provider.normalizeResolvedModel?.({
          provider: "openrouter",
          modelId: "x-ai/grok-4-1-fast",
          model: createModel({
            id: "x-ai/grok-4-1-fast",
            provider: "openrouter",
            api: "openai-completions",
            baseUrl: "https://openrouter.ai/api/v1",
          }),
        }),
      ).toMatchObject({
        compat: {
          toolSchemaProfile: "xai",
          nativeWebSearchTool: true,
          toolCallArgumentsEncoding: "html-entities",
        },
      });
    });
  });

  describe("openai-codex", () => {
    it("owns OAuth refresh directly without reaching pi (#14)", () => {
      const provider = requireProviderContractProvider("openai-codex");
      expect(typeof provider.refreshOAuth).toBe("function");
      expect(typeof provider.webOAuth?.start).toBe("function");
      expect(typeof provider.webOAuth?.callback).toBe("function");
      expect(typeof provider.fetchAccountIdentity).toBe("function");
    });

    // The curated catalogue is openai-codex's only model source (2026-09-24).
    it("resolves no dynamic model: the catalogue is its only model source", () => {
      expect(requireProviderContractProvider("openai-codex").resolveDynamicModel).toBeUndefined();
    });

    it("owns codex transport defaults", () => {
      const provider = requireProviderContractProvider("openai-codex");
      expect(
        provider.prepareExtraParams?.({
          provider: "openai-codex",
          modelId: "gpt-5.4",
          extraParams: { temperature: 0.2 },
        }),
      ).toEqual({
        temperature: 0.2,
        transport: "auto",
      });
    });

    it("names Codex as its own family's harness, whose pool its ChatGPT sign-ins join by themselves", () => {
      expect(requireProviderContractProvider("openai-codex").familyHarnesses).toEqual(["codex"]);
    });

    it("owns reading a usage limit off a refusal", () => {
      const provider = requireProviderContractProvider("openai-codex");
      const now = Date.UTC(2026, 10, 17, 12, 0, 0);
      const reset = now + 3 * 60 * 60 * 1000;
      expect(
        provider.readAccountLimit?.({
          provider: "openai-codex",
          status: 429,
          headers: new Headers({ "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300" }),
          body: JSON.stringify({ error: { type: "usage_limit_reached", resets_at: reset / 1000 } }),
          now,
        }),
      ).toEqual({ kind: "account", until: reset, reason: "5h-limit" });
    });

    it("owns usage snapshot fetching", async () => {
      const provider = requireProviderContractProvider("openai-codex");
      const mockFetch = createProviderUsageFetch(async (url) => {
        if (url.includes("chatgpt.com/backend-api/wham/usage")) {
          return makeResponse(200, {
            rate_limit: {
              primary_window: {
                used_percent: 12,
                limit_window_seconds: 10800,
                reset_at: 1_705_000,
              },
            },
            plan_type: "Plus",
          });
        }
        return makeResponse(404, "not found");
      });

      await expect(
        provider.fetchUsageSnapshot?.({
          config: {} as never,
          env: {} as NodeJS.ProcessEnv,
          provider: "openai-codex",
          token: "codex-token",
          accountId: "acc-1",
          timeoutMs: 5_000,
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
      ).resolves.toEqual({
        provider: "openai-codex",
        displayName: "ChatGPT subscription",
        windows: [{ label: "3h", usedPercent: 12, resetAt: 1_705_000_000 }],
        plan: "Plus",
      });
    });
  });

  describe("zai", () => {
    // The curated catalogue is zai's only model source (2026-09-24). GLM-5 is a
    // superseded id: the superseded passes move a pin on it to its successor.
    it("resolves no dynamic model: the catalogue is its only model source", () => {
      expect(requireProviderContractProvider("zai").resolveDynamicModel).toBeUndefined();
    });

    it("owns usage auth resolution", async () => {
      const provider = requireProviderContractProvider("zai");
      await expect(
        provider.resolveUsageAuth?.({
          config: {} as never,
          env: {
            ZAI_API_KEY: "env-zai-token",
          } as NodeJS.ProcessEnv,
          provider: "zai",
          resolveApiKeyFromConfigAndStore: () => "env-zai-token",
          resolveOAuthToken: async () => null,
        }),
      ).resolves.toEqual({
        token: "env-zai-token",
      });
    });

    it("ignores the legacy pi auth file for usage auth: only the connection's key counts", async () => {
      const provider = requireProviderContractProvider("zai");
      const home = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-zai-contract-"));
      await fs.mkdir(path.join(home, ".pi", "agent"), { recursive: true });
      await fs.writeFile(
        path.join(home, ".pi", "agent", "auth.json"),
        `${JSON.stringify({ "z-ai": { access: "legacy-zai-token" } }, null, 2)}\n`,
        "utf8",
      );

      try {
        await expect(
          provider.resolveUsageAuth?.({
            config: {} as never,
            env: { HOME: home } as NodeJS.ProcessEnv,
            provider: "zai",
            resolveApiKeyFromConfigAndStore: () => undefined,
            resolveOAuthToken: async () => null,
          }),
        ).resolves.toBeNull();
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    });

    it("owns usage snapshot fetching", async () => {
      const provider = requireProviderContractProvider("zai");
      const mockFetch = createProviderUsageFetch(async (url) => {
        if (url.includes("api.z.ai/api/monitor/usage/quota/limit")) {
          return makeResponse(200, {
            success: true,
            code: 200,
            data: {
              planName: "Pro",
              limits: [
                {
                  type: "TOKENS_LIMIT",
                  percentage: 25,
                  unit: 3,
                  number: 6,
                  nextResetTime: "2026-01-07T06:00:00Z",
                },
              ],
            },
          });
        }
        return makeResponse(404, "not found");
      });

      await expect(
        provider.fetchUsageSnapshot?.({
          config: {} as never,
          env: {} as NodeJS.ProcessEnv,
          provider: "zai",
          token: "env-zai-token",
          timeoutMs: 5_000,
          fetchFn: mockFetch as unknown as typeof fetch,
        }),
      ).resolves.toEqual({
        provider: "zai",
        displayName: "z.ai",
        windows: [{ label: "Tokens (6h)", usedPercent: 25, resetAt: 1_767_765_600_000 }],
        plan: "Pro",
      });
    });
  });

  describe("kimi", () => {
    it("names the Kimi Code CLI as its own family's harness, whose pool its membership keys join by themselves", () => {
      expect(requireProviderContractProvider("kimi").familyHarnesses).toEqual(["kimi"]);
    });

    it("owns Kimi Code OAuth refresh", () => {
      expect(typeof requireProviderContractProvider("kimi").refreshOAuth).toBe("function");
    });
  });

  describe("extension-owned sign-in and OAuth refresh hooks", () => {
    it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
      "wires webOAuth, fetchAccountIdentity, and refreshOAuth on anthropic and xai",
      () => {
        for (const providerId of ["anthropic", "xai"] as const) {
          const provider = requireProviderContractProvider(providerId);
          expect(typeof provider.webOAuth?.start, `${providerId}.webOAuth.start`).toBe("function");
          expect(typeof provider.webOAuth?.callback, `${providerId}.webOAuth.callback`).toBe("function");
          expect(typeof provider.fetchAccountIdentity, `${providerId}.fetchAccountIdentity`).toBe("function");
          expect(typeof provider.refreshOAuth, `${providerId}.refreshOAuth`).toBe("function");
        }
      },
    );

    it("wires deviceSignIn and refreshOAuth on github-copilot", () => {
      const provider = requireProviderContractProvider("github-copilot");
      expect(typeof provider.deviceSignIn?.requestCode).toBe("function");
      expect(typeof provider.deviceSignIn?.poll).toBe("function");
      expect(typeof provider.deviceSignIn?.verifyTokens).toBe("function");
      expect(typeof provider.refreshOAuth).toBe("function");
    });

    it("wires refreshOAuth on chutes and openrouter", () => {
      expect(typeof requireProviderContractProvider("chutes").refreshOAuth).toBe("function");
      expect(typeof requireProviderContractProvider("openrouter").refreshOAuth).toBe("function");
    });
  });
});

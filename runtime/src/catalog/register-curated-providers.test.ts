// The auth single-store decision is memoised per process, so in a shared
// (non-isolated) fork whichever file resolves an auth path first decides for
// every later file. With it enabled, resolveAuthStorePath(<temp agentDir>)
// returns the canonical HOME store instead of this test's empty temp dir, and
// a sibling's credential makes the "no credential present" cases register
// providers they should not. Pin the opt-out before the first path
// resolution -- module scope, above the imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureModel, realCatalogue, useFixtureCatalogue } from "../../test/helpers/models.js";
import { upsertAuthProfile } from "../agents/auth-profiles.js";
import { discoverAuthStorage, discoverModels } from "../agents/pi-model-discovery.js";
import { isCuratedKnownProvider, KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import {
  CURATED,
  curatedRowsForProvider,
  DISABLED_MODEL_IDS,
  recommendedModelForProvider,
  toModelDefinition,
  toModelEntry,
} from "./curated-models.js";
import {
  isHandWiredCuratedProvider,
  MODELS_JSON_CURATED_PROVIDER_IDS,
  registerCuratedProviders,
} from "./register-curated-providers.js";
import { isRemovedModel } from "./removed-models.js";

// Stage 2 acceptance: curated model ids resolve via the per-run ModelRegistry
// with NO 1p.json / models.json row (an empty tmp agent dir => pi-ai
// built-ins only + our curated registration). This is the dispatch path that
// takes over once the boot injector is removed.
describe("registerCuratedProviders (wired through discoverModels)", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "curated-registry-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("resolves the curated flagship of every fixed-connection provider with no config row", async () => {
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const cases = [
      { provider: "anthropic", catalogueProvider: "anthropic" },
      { provider: "openai", catalogueProvider: "openai" },
      { provider: "openai-codex", catalogueProvider: "codex" },
    ] as const;
    for (const { provider, catalogueProvider } of cases) {
      const flagship = recommendedModelForProvider(catalogueProvider);
      expect(flagship).toBeTruthy();
      const model = registry.find(provider, flagship!);
      expect(model, `${provider}/${flagship} should resolve`).toBeTruthy();
    }
  });

  it("carries every projected compat flag through to the resolved model", async () => {
    // toRegistryModels hand-lists the fields it forwards, so dropping one is a
    // plausible refactor slip that nothing else would notice. compat is the
    // load-bearing one: it carries supportsToolSearch (prompt-cache behaviour on
    // the gpt-5.4+ rows) and, since old tracker #283, the supportsTools flag
    // derived from `capabilities["tool-use"]`. Derived from the catalogue rather
    // than pinned to an id, so a model prune cannot break it.
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const dispatchableWithCompat = Object.values(CURATED)
      .flat()
      .filter((m) => m.api && m.cost && toModelDefinition(m).compat);
    expect(dispatchableWithCompat.length).toBeGreaterThan(0);
    for (const row of dispatchableWithCompat) {
      const resolved = registry.find(row.provider, row.id) as { compat?: unknown } | undefined;
      if (!resolved) {
        continue;
      } // credential-gated provider; other cases cover resolution
      expect(resolved.compat, `${row.provider}/${row.id} lost its compat in registration`).toEqual(
        toModelDefinition(row).compat,
      );
    }
  });

  it("makes every chat provider's recommended row a model that can drive agent loops", () => {
    // The recommended row is the provider's default: the implicit routing
    // default and every provider-default consumer lead with it, so it must be
    // able to drive the tool loop a default route puts it in.
    for (const provider of realCatalogue.providers()) {
      const rows = curatedRowsForProvider(provider);
      if (!rows.some((row) => row.capabilities?.chat !== "unsupported")) {
        continue;
      }
      const recommended = realCatalogue.recommended(provider);
      expect(toModelEntry(recommended.row).capabilities?.agentic, recommended.ref).toBe("native");
    }
  });

  it("keeps exactly one recommended chat default per curated provider", () => {
    for (const provider of realCatalogue.providers()) {
      const rows = curatedRowsForProvider(provider);
      if (!rows.some((row) => row.capabilities?.chat !== "unsupported")) {
        continue;
      }
      expect(
        rows.filter((model) => model.recommended),
        `${provider} recommended rows`,
      ).toHaveLength(1);
    }
  });

  it("keeps a superseded or disabled id out of the current rows, and off the remove list", () => {
    // Curation, not retirement: a superseded id still resolves at the provider,
    // so its stale pins are repointed to the successor, never dropped.
    const superseded = realCatalogue.superseded();
    expect(curatedRowsForProvider(superseded.provider).map((row) => row.id)).not.toContain(superseded.id);
    expect(isRemovedModel(superseded.ref)).toBe(false);
    const disabled = realCatalogue.disabled();
    expect(DISABLED_MODEL_IDS).toContain(disabled.ref);
    expect(curatedRowsForProvider(disabled.provider).map((row) => row.id)).not.toContain(disabled.id);
  });

  it("resolves the Anthropic flagship with a calculateCost-safe cost", async () => {
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const flagship = realCatalogue.recommended("anthropic");
    const model = registry.find(flagship.provider, flagship.id);
    expect(model).toBeTruthy();
    // pi-ai's calculateCost reads model.cost.input with no null guard.
    expect(model?.cost?.input).toBeTypeOf("number");
  });

  it("registers the curated set as a full replacement (registry == curated for the provider)", async () => {
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const expectedAnthropic = CURATED.anthropic.filter((m) => m.api && m.cost).length;
    const inRegistry = registry.getAll().filter((m) => m.provider === "anthropic").length;
    expect(inRegistry).toBe(expectedAnthropic);
  });

  it("does not register the auth-gated providers when no credential is present", async () => {
    // Empty temp dir => no google/cloud-ollama credential => gates are off.
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const flagship = recommendedModelForProvider("cloudOllama");
    expect(flagship).toBeTruthy();
    expect(registry.find("cloud-ollama", flagship!)).toBeFalsy();
  });

  it("registers cloud-ollama from an auth-profile credential", async () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "curated-cloud-ollama-"));
    try {
      await upsertAuthProfile({
        profileId: "cloud-ollama:default",
        credential: {
          type: "api_key",
          provider: "cloud-ollama",
          key: "ollama-key", // pragma: allowlist secret
        },
        agentDir,
      });
      const registry = await discoverModels(discoverAuthStorage(agentDir), agentDir);
      const flagship = recommendedModelForProvider("cloudOllama");
      expect(flagship).toBeTruthy();
      expect(registry.find("cloud-ollama", flagship!)).toBeTruthy();
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("registerCuratedProviders auth-gated providers", () => {
  function fakeRegistry() {
    const registered: string[] = [];
    return {
      registered,
      registerProvider(nameOrProvider: string | Provider) {
        registered.push(typeof nameOrProvider === "string" ? nameOrProvider : nameOrProvider.id);
      },
    };
  }

  it("registers only the fixed-connection providers by default", () => {
    const registry = fakeRegistry();
    registerCuratedProviders(registry);
    expect(registry.registered).toEqual(["anthropic", "openai", "openai-codex"]);
  });

  it("adds google only when gated on", () => {
    const registry = fakeRegistry();
    registerCuratedProviders(registry, { registerGoogle: true });
    expect(registry.registered).toContain("google");
    expect(registry.registered).not.toContain("cloud-ollama");
  });

  it("adds cloud-ollama only when a key is provided", () => {
    const withKey = fakeRegistry();
    registerCuratedProviders(withKey, { cloudOllamaApiKey: "ollama-key" }); // pragma: allowlist secret
    expect(withKey.registered).toContain("cloud-ollama");
    expect(withKey.registered).not.toContain("google");

    // Empty / whitespace key => not registered.
    const blank = fakeRegistry();
    registerCuratedProviders(blank, { cloudOllamaApiKey: "  " });
    expect(blank.registered).not.toContain("cloud-ollama");
  });
});

describe("registerCuratedProviders generic gated providers", () => {
  useFixtureCatalogue();

  function capturingRegistry() {
    const calls: Array<{
      id: string;
      config: { baseUrl?: string; api?: string; apiKey?: string; models?: unknown[] };
    }> = [];
    return {
      calls,
      registerProvider(id: string, config: (typeof calls)[number]["config"]) {
        calls.push({ id, config });
      },
    };
  }

  it("registers a gated provider's dispatchable rows at the connection it was given, with the inert key", () => {
    const flagship = fixtureModel("api-flagship");
    const registry = capturingRegistry();
    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: flagship.provider, baseUrl: "https://fixture.invalid/v1", api: "openai-completions" }],
      isProviderInstalled: () => true,
    });
    const call = registry.calls.find((entry) => entry.id === flagship.provider);
    expect(call?.config.baseUrl).toBe("https://fixture.invalid/v1");
    expect(call?.config.api).toBe("openai-completions");
    expect(call?.config.apiKey).toBe("player-one-curated-registration"); // pragma: allowlist secret
    const dispatchable = curatedRowsForProvider(flagship.provider).filter((row) => row.api && row.cost);
    expect(call?.config.models).toHaveLength(dispatchable.length);
  });

  it("registers each row of a two-API provider at its own API's base URL", () => {
    const responses = fixtureModel("gateway-responses");
    const messages = fixtureModel("gateway-messages");
    expect(responses.provider).toBe(messages.provider);
    expect(responses.row.api).not.toBe(messages.row.api);
    const calls: Array<{ id: string; config: { baseUrl?: string; models?: Array<{ id: string; baseUrl?: string }> } }> =
      [];
    registerCuratedProviders(
      {
        registerProvider(id: string, config: (typeof calls)[number]["config"]) {
          calls.push({ id, config });
        },
      } as never,
      {
        gatedProviders: [
          {
            id: responses.provider,
            baseUrl: "https://gateway.invalid/v1",
            api: "openai-completions",
            baseUrlByApi: { [messages.row.api!]: "https://gateway.invalid/messages" },
          },
        ],
        isProviderInstalled: () => true,
      },
    );
    const models = calls.find((entry) => entry.id === responses.provider)?.config.models ?? [];
    // The row whose API has an entry dispatches there; the other keeps the
    // provider's base URL (no model-level override at all).
    expect(models.find((model) => model.id === messages.id)?.baseUrl).toBe("https://gateway.invalid/messages");
    expect(models.find((model) => model.id === responses.id)).toBeDefined();
    expect(models.find((model) => model.id === responses.id)?.baseUrl).toBeUndefined();
    expect(calls.find((entry) => entry.id === responses.provider)?.config.baseUrl).toBe("https://gateway.invalid/v1");
  });

  it("skips a gated provider with no dispatchable row", () => {
    const media = fixtureModel("media-image");
    const registry = capturingRegistry();
    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: media.provider, baseUrl: "https://fixture.invalid", api: "openai-completions" }],
      isProviderInstalled: () => true,
    });
    expect(registry.calls.map((entry) => entry.id)).not.toContain(media.provider);
  });

  it("omits unmounted providers when isProviderInstalled returns false", () => {
    const flagship = fixtureModel("api-flagship");
    const registry = capturingRegistry();
    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: flagship.provider, baseUrl: "https://fixture.invalid/v1", api: "openai-completions" }],
      isProviderInstalled: (id) => id !== flagship.provider && id !== "anthropic",
    });
    expect(registry.calls.map((entry) => entry.id)).not.toContain(flagship.provider);
    expect(registry.calls.map((entry) => entry.id)).not.toContain("anthropic");
  });
});

describe("registerCuratedProviders keeps each hand-wired provider on its own rule", () => {
  it("gives every hand-wired provider a KNOWN_PROVIDERS entry marked curated, so discovery never replaces it", () => {
    // Discovery skips a providers-store record by isCuratedKnownProvider alone,
    // which is sound only while every hand-wired provider is also a curated
    // KNOWN_PROVIDERS entry.
    const ids = new Set([...realCatalogue.providers(), ...Object.keys(KNOWN_PROVIDERS)]);
    const handWired = [...ids].filter((id) => isHandWiredCuratedProvider(id));
    expect(handWired.length).toBeGreaterThan(0);
    // A provider registered through models.json may have no KNOWN_PROVIDERS
    // entry at all (Anthropic on Vertex has no connect card, so no store
    // record); one that has an entry must mark it curated.
    const modelsJson = new Set<string>(MODELS_JSON_CURATED_PROVIDER_IDS);
    expect(
      handWired.filter((id) => !isCuratedKnownProvider(id) && !(modelsJson.has(id) && !KNOWN_PROVIDERS[id])),
    ).toEqual([]);
  });

  it("never registers a models.json provider (Amazon Bedrock, Anthropic on Vertex) with the inert key", () => {
    const calls: Array<{ id: string; apiKey?: string }> = [];
    const registry = {
      registerProvider(id: string, config: { apiKey?: string }) {
        calls.push({ id, apiKey: config.apiKey }); // secret-scan-ok: captured fixture
      },
    };
    for (const id of MODELS_JSON_CURATED_PROVIDER_IDS) {
      expect(isHandWiredCuratedProvider(id), id).toBe(true);
    }
    registerCuratedProviders(registry as never, {
      gatedProviders: MODELS_JSON_CURATED_PROVIDER_IDS.map((id) => ({
        id,
        baseUrl: "https://fixture.invalid",
        api: "bedrock-converse-stream",
      })),
    });
    expect(calls.map((entry) => entry.id)).not.toContain("amazon-bedrock");
    expect(calls.map((entry) => entry.id)).not.toContain("anthropic-vertex");
  });

  it("never lets a gated entry stand in for a hand-wired provider or override its connection", () => {
    const calls: Array<{ id: string; baseUrl?: string; apiKey?: string }> = [];
    const registry = {
      registerProvider(id: string, config: { baseUrl?: string; apiKey?: string }) {
        calls.push({ id, baseUrl: config.baseUrl, apiKey: config.apiKey });
      },
    };
    const anthropic = realCatalogue.recommended("anthropic");
    expect(isHandWiredCuratedProvider(anthropic.provider)).toBe(true);
    registerCuratedProviders(registry as never, {
      gatedProviders: [{ id: anthropic.provider, baseUrl: "https://fixture.invalid", api: "openai-completions" }],
    });
    const own = calls.filter((entry) => entry.id === anthropic.provider);
    expect(own).toHaveLength(1);
    expect(own[0]?.baseUrl).not.toBe("https://fixture.invalid");
  });
});

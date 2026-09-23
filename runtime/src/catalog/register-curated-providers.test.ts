// The auth single-store decision is memoised per process, so in a shared
// (non-isolated) fork whichever file resolves an auth path first decides for
// every later file. With it enabled, resolveAuthStorePath(<temp agentDir>)
// returns the canonical HOME store instead of this test's empty temp dir, and
// a sibling's credential makes the "no credential present" cases register
// providers they should not. Pin the opt-out before the first path
// resolution -- module scope, above the imports.
process.env.EASY_AUTH_SINGLE_STORE = "0";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertAuthProfile } from "../agents/auth-profiles.js";
import { discoverAuthStorage, discoverModels } from "../agents/pi-model-discovery.js";
import {
  CURATED,
  DISABLED_MODEL_IDS,
  recommendedModelForProvider,
  toModelDefinition,
  toModelEntry,
} from "./curated-models.js";
import { registerCuratedProviders } from "./register-curated-providers.js";
import { isRemovedModel } from "./removed-models.js";

// Stage 2 acceptance: curated model ids resolve via the per-run ModelRegistry
// with NO openclaw.json / models.json row (an empty tmp agent dir => pi-ai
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
    // the gpt-5.4+ rows) and, since agency-agent#283, the supportsTools flag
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

  it("uses GPT-6 Sol on the API and GPT-5.6 Terra on Codex as the agentic, coding-native flagships", () => {
    expect(recommendedModelForProvider("openai")).toBe("gpt-6-sol");
    expect(recommendedModelForProvider("codex")).toBe("gpt-5.6-terra");
    const apiSol = CURATED.openai.find((model) => model.id === "gpt-6-sol");
    const terra = CURATED.codex.find((model) => model.id === "gpt-5.6-terra");
    expect(apiSol).toBeDefined();
    expect(terra).toBeDefined();
    expect(toModelEntry(apiSol!).capabilities).toMatchObject({
      agentic: "native",
      coding: "native",
    });
    expect(toModelEntry(terra!).capabilities).toMatchObject({
      agentic: "native",
      coding: "native",
    });
    expect(apiSol?.cost).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheWrite: 2.5,
    });
    expect(terra?.reasoning).toBe(true);
  });

  it("uses Claude Opus 5.5 as the Anthropic flagship and omits deprecated Claude rows", () => {
    const anthropicIds = CURATED.anthropic.map((model) => model.id);
    const opus = CURATED.anthropic.find((model) => model.id === "claude-opus-5-5");

    expect(recommendedModelForProvider("anthropic")).toBe("claude-opus-5-5");
    expect(anthropicIds).not.toEqual(
      expect.arrayContaining(["claude-opus-4-6", "claude-opus-4-7", "claude-sonnet-4-6"]),
    );
    expect(DISABLED_MODEL_IDS).toContain("anthropic/claude-sonnet-4-6");
    // Opus 5 was dropped as superseded by Opus 5.5 on 2026-09-22. Curation,
    // not retirement: Anthropic still serves it, so it is neither curated nor
    // on the remove list, and stale pins repoint to the flagship.
    expect(anthropicIds).not.toContain("claude-opus-5");
    expect(isRemovedModel("anthropic/claude-opus-5")).toBe(false);
    expect(opus).toMatchObject({
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
    });
    expect(toModelEntry(opus!).capabilities).toMatchObject({
      agentic: "native",
      coding: "native",
      reasoning: "native",
    });
  });

  it("carries no GPT-5.4 on either OpenAI surface", () => {
    // Bare 5.4 went on 2026-07-20; the named Pro/Mini/Nano variants followed on
    // 2026-08-16 when the whole family was retired. Only 5.5 and 5.6 are in
    // use, on the API as well as the subscription surfaces.
    for (const surface of ["openai", "codex"] as const) {
      const ids = CURATED[surface].map((model) => model.id);
      expect({ surface, stale: ids.filter((id) => id.startsWith("gpt-5.4")) }).toEqual({
        surface,
        stale: [],
      });
    }
  });

  it("keeps exactly one recommended chat default per curated provider", () => {
    const chatProviders = [
      "anthropic",
      "openai",
      "codex",
      "xai",
      "google",
      "cloudOllama",
      "zai",
      "moonshot",
      "kimi",
    ] as const;
    for (const provider of chatProviders) {
      expect(
        CURATED[provider].filter((model) => model.recommended),
        `${provider} recommended rows`,
      ).toHaveLength(1);
    }
  });

  it("carries the current Kimi API (moonshot) and Kimi Code (kimi) catalogue facts", () => {
    // Kimi API / Open Platform (per-token). Flagship kimi-k3, 1M context,
    // pay-as-you-go pricing verified platform.kimi.ai 2026-08-12.
    expect(recommendedModelForProvider("moonshot")).toBe("kimi-k3");
    expect(CURATED.moonshot.find((m) => m.id === "kimi-k3")).toMatchObject({
      contextWindow: 1_048_576,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    });
    // k2.6 was dropped on 2026-08-16: k2.7-code supersedes it at the identical
    // price, same context and inputs, with a coding grade it never had.
    expect(CURATED.moonshot.map((m) => m.id)).toEqual(
      expect.arrayContaining(["kimi-k3", "kimi-k2.7-code", "kimi-k2.7-code-highspeed"]),
    );
    expect(CURATED.moonshot.map((m) => m.id)).not.toContain("kimi-k2.6");

    // Kimi Code (subscription, plan-billed => zero cost). Default kimi-for-coding
    // (K2.7 Code); real ids k3 (1M) + k3-256k (256k); k3[1m] is Claude Code
    // environment syntax, not a served id. Verified www.kimi.com/code/docs 2026-08-12.
    expect(recommendedModelForProvider("kimi")).toBe("kimi-for-coding");
    const kimiIds = CURATED.kimi.map((m) => m.id);
    expect(kimiIds).toEqual(expect.arrayContaining(["kimi-for-coding", "k3", "k3-256k", "kimi-for-coding-highspeed"]));
    expect(kimiIds).not.toContain("k3[1m]");
    expect(CURATED.kimi.find((m) => m.id === "k3")?.contextWindow).toBe(1_048_576);
    expect(CURATED.kimi.find((m) => m.id === "k3-256k")?.contextWindow).toBe(262_144);
    for (const row of CURATED.kimi) {
      expect(row.cost, `${row.id} cost`).toEqual({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      });
    }
  });

  it("carries the current Google, xAI, Z.AI and Ollama catalogue facts", () => {
    expect(CURATED.google.map((model) => model.id)).toEqual(
      expect.arrayContaining([
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.1-flash-image",
        "gemini-3.1-flash-lite-image",
        "gemini-3-pro-image",
      ]),
    );
    expect(recommendedModelForProvider("google")).toBe("gemini-3.8-flash");
    expect(CURATED.google.find((model) => model.id === "gemini-3.6-flash")?.cost).toEqual({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.15,
      cacheWrite: 0,
    });
    expect(CURATED.google.find((model) => model.id === "gemini-3.5-flash-lite")?.cost).toEqual({
      input: 0.3,
      output: 2.5,
      cacheRead: 0.03,
      cacheWrite: 0,
    });
    expect(CURATED.google.map((model) => model.id)).not.toEqual(
      expect.arrayContaining(["gemini-3.1-flash-image-preview", "gemini-3-pro-image-preview"]),
    );

    expect(CURATED.xai.find((model) => model.id === "grok-4.6")?.cost?.cacheRead).toBe(0.5);
    expect(CURATED.xai.find((model) => model.id === "grok-build-0.1")?.cost).toMatchObject({
      input: 1,
      output: 2,
      cacheRead: 0.2,
    });
    expect(CURATED.xai.map((model) => model.id)).toContain("grok-4.20-0309-reasoning");

    const glm52 = CURATED.zai.find((model) => model.id === "glm-5.2");
    expect(recommendedModelForProvider("zai")).toBe("glm-5.3");
    expect(glm52?.cost).toMatchObject({ input: 1.4, output: 4.4, cacheRead: 0.26 });
    expect(toModelEntry(glm52!).capabilities).toMatchObject({
      agentic: "native",
      coding: "native",
    });

    expect(CURATED.cloudOllama.map((model) => model.id)).not.toEqual(
      expect.arrayContaining([
        "gemini-3-flash-preview",
        "qwen3-vl:235b",
        "qwen3-coder:480b",
        "qwen3-next:80b",
        "devstral-2:123b",
      ]),
    );
  });

  it("keeps audited first-party API prices on the curated rows", () => {
    expect(CURATED.anthropic.find((model) => model.id === "claude-opus-5-5")?.cost).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 8,
    });
    expect(CURATED.anthropic.find((model) => model.id === "claude-fable-5-1")?.cost).toEqual({
      input: 10,
      output: 50,
      cacheRead: 0.25,
      cacheWrite: 20,
    });
    expect(CURATED.anthropic.find((model) => model.id === "claude-sonnet-5")?.cost).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheWrite: 4,
    });
    expect(CURATED.anthropic.find((model) => model.id === "claude-haiku-4-5-20251001")?.cost).toEqual({
      input: 1,
      output: 5,
      cacheRead: 0.1,
      cacheWrite: 2,
    });
    expect(CURATED.openai.find((model) => model.id === "gpt-6-sol")?.cost).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheWrite: 2.5,
    });
    expect(CURATED.openai.find((model) => model.id === "gpt-6-luna")?.cost).toEqual({
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
    });
    expect(CURATED.xai.find((model) => model.id === "grok-4.5")?.cost).toEqual({
      input: 2,
      output: 6,
      cacheRead: 0.5,
      cacheWrite: 0,
    });
  });

  it("resolves claude-opus-5-5 with a calculateCost-safe cost", async () => {
    const registry = await discoverModels(discoverAuthStorage(dir), dir);
    const model = registry.find("anthropic", "claude-opus-5-5");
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

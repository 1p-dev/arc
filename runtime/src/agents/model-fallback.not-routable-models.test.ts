import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { passOverNotRoutableFallbacks } from "./model-fallback-routable.js";
import { runWithModelFallback } from "./model-fallback.js";
import { closeRoutingStore, setModelNotRoutable, setRoutingDbPathForTests } from "./routing/store.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

// Routable model lists, phase 3, the fallback walk: a model in the Not routable
// list is never a failover target and is still the requested model when it was
// chosen on purpose. It composes with the account rule in the same function.

const HOUR = 60 * 60 * 1000;

const accounts: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:max": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
    "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
    "google:key": { type: "api_key", provider: "google", key: "sk-g" }, // secret-scan-ok
  },
};

describe("which candidates of the walk leave it as not routable", () => {
  const candidates = [
    { provider: "anthropic", model: "claude-opus-5" },
    { provider: "openai", model: "gpt-6-sol" },
    { provider: "google", model: "gemini-4" },
  ];

  it("passes over a later candidate whose model is kept out, and says why", () => {
    const {
      candidates: kept,
      passedOver,
      passedOverCandidates,
    } = passOverNotRoutableFallbacks({
      candidates,
      store: null,
      notRoutableModels: new Set(["openai/gpt-6-sol"]),
    });
    expect(kept.map((c) => c.model)).toEqual(["claude-opus-5", "gemini-4"]);
    expect(passedOver).toEqual([{ ref: "openai/gpt-6-sol", outcome: "skipped", reason: "model_not_routable" }]);
    expect(passedOverCandidates).toHaveLength(1);
  });

  it("keeps the requested model when it is the one kept out: it was chosen on purpose", () => {
    const { candidates: kept, passedOver } = passOverNotRoutableFallbacks({
      candidates,
      store: null,
      notRoutableModels: new Set(["anthropic/claude-opus-5"]),
    });
    expect(kept).toHaveLength(3);
    expect(passedOver).toEqual([]);
  });

  it("reports the account's level when the account and the model are both kept out", () => {
    const { passedOver } = passOverNotRoutableFallbacks({
      candidates,
      store: { ...accounts, accountPlace: { "openai:key": "not_routable" } },
      notRoutableModels: new Set(["openai/gpt-6-sol"]),
    });
    expect(passedOver).toEqual([{ ref: "openai/gpt-6-sol", outcome: "skipped", reason: "account_not_routable" }]);
  });

  it("walks as it did when the list is empty", () => {
    expect(passOverNotRoutableFallbacks({ candidates, store: null }).candidates).toEqual(candidates);
  });
});

describe("a walk over models in the Not routable list", () => {
  afterEach(() => {
    resetModelFallbackFixture();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  async function walk(params: {
    notRoutable: string[];
    provider: string;
    model: string;
    fallbacks: string[];
    run: (provider: string, model: string) => Promise<string>;
  }) {
    return withStateDirEnv("not-routable-walk-", async ({ stateDir }) => {
      setRoutingDbPathForTests(":memory:");
      for (const key of params.notRoutable) {
        setModelNotRoutable(key, true);
      }
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(accounts, agentDir);
      const cfg = makeModelFallbackCfg({} as never);
      return runWithModelFallback({
        cfg,
        provider: params.provider,
        model: params.model,
        agentDir,
        fallbacksOverride: params.fallbacks,
        run: params.run,
      });
    });
  }

  it("never fails over to a model kept out, and goes on to the next", async () => {
    const tried: string[] = [];
    const result = await walk({
      notRoutable: ["openai/gpt-6-sol"],
      provider: "anthropic",
      model: "claude-opus-5",
      fallbacks: ["openai/gpt-6-sol", "google/gemini-4"],
      run: async (provider, model) => {
        tried.push(`${provider}/${model}`);
        if (provider === "anthropic") {
          throw new FailoverError("rate limited", { reason: "rate_limit", provider, model });
        }
        return "served";
      },
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["anthropic/claude-opus-5", "google/gemini-4"]);
  });

  it("runs on a model kept out when it is the requested one: a chat pinned to it", async () => {
    const tried: string[] = [];
    const result = await walk({
      notRoutable: ["openai/gpt-6-sol"],
      provider: "openai",
      model: "gpt-6-sol",
      fallbacks: ["google/gemini-4"],
      run: async (provider, model) => {
        tried.push(`${provider}/${model}`);
        return "served";
      },
    });
    expect(result.result).toBe("served");
    expect(tried).toEqual(["openai/gpt-6-sol"]);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { kindAccountFacts } from "../routing/kind-sources.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  writeAccountPool,
  type AccountPool,
} from "../routing/pools-store.js";
import { closeRoutingStore } from "../routing/store.js";
import { createBatchAvailabilityEvaluator } from "./evaluate.js";

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai:primary": { type: "api_key", provider: "openai", key: "fixture-openai-key" }, // secret-scan-ok
      "anthropic:primary": { type: "api_key", provider: "anthropic", key: "fixture-anthropic-key" }, // secret-scan-ok
      "google:primary": { type: "api_key", provider: "google", key: "fixture-google-key" }, // secret-scan-ok
    },
  };
}

describe("call-local batch availability snapshot", () => {
  let tmpRoot: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-availability-snapshot-"));
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tmpRoot;
    closeRoutingStore();
  });

  afterEach(() => {
    closeRoutingStore();
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("reads the pool once across 200+ rows in createBatchAvailabilityEvaluator", () => {
    const store = makeStore();
    const pool: AccountPool = {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["openai:primary", "anthropic:primary", "google:primary"],
      strategy: { kind: "inherit" },
    };
    const readPool = vi.fn((id: string) => (id === DEFAULT_ACCOUNT_POOL_ID ? pool : undefined));

    const evaluate = createBatchAvailabilityEvaluator({
      kind: "chat",
      caller: "operator",
      deps: {
        store,
        providers: [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
        readPool,
      },
    });

    const providers = ["openai", "anthropic", "google"];
    for (let i = 0; i < 210; i += 1) {
      const provider = providers[i % providers.length];
      const verdict = evaluate({ provider, model: `model-${i}` });
      expect(verdict.enabled).toBe(true);
    }

    expect(readPool).toHaveBeenCalledTimes(1);
  });

  it("reads the pool once across 200+ rows in kindAccountFacts", () => {
    const store = makeStore();
    const pool: AccountPool = {
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["openai:primary", "anthropic:primary", "google:primary"],
      strategy: { kind: "inherit" },
    };
    const readPool = vi.fn((id: string) => (id === DEFAULT_ACCOUNT_POOL_ID ? pool : undefined));

    const facts = kindAccountFacts({
      kind: "pdf-reading",
      authStore: store,
      readPool,
    });

    const providers = ["openai", "anthropic", "google"];
    for (let i = 0; i < 205; i += 1) {
      const provider = providers[i % providers.length];
      facts.availability({ provider, key: `${provider}/model-${i}` });
    }

    expect(readPool).toHaveBeenCalledTimes(1);
  });

  it("keeps snapshots call-local so two consecutive calls see a pool change made between them", () => {
    const store = makeStore();
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["openai:primary"],
      strategy: { kind: "inherit" },
    });

    // Call 1: openai:primary is in the pool and pdf-reading is enabled.
    const batch1 = createBatchAvailabilityEvaluator({
      kind: "pdf-reading",
      caller: "automatic",
      deps: {
        store,
        providers: [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
      },
    });
    const facts1 = kindAccountFacts({ kind: "pdf-reading", authStore: store });

    const v1 = batch1({ provider: "openai", model: "gpt-5" });
    expect(v1.reason).not.toBe("disabled_capability_for_pool");
    expect(v1.reason).not.toBe("not_in_pool");
    expect(facts1.modelUnserved?.({ provider: "openai", key: "openai/gpt-5" })).toBeUndefined();

    // Mutate the real SQLite pool between calls: disable pdf-reading on the Default Pool.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["openai:primary"],
      disabledKinds: { "pdf-reading": true },
      strategy: { kind: "inherit" },
    });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.disabledKinds?.["pdf-reading"]).toBe(true);

    // Call 2: fresh batch / kindAccountFacts immediately observes the pool mutation.
    const batch2 = createBatchAvailabilityEvaluator({
      kind: "pdf-reading",
      caller: "automatic",
      deps: {
        store,
        providers: [],
        ignoredModelKeys: new Set(),
        modelSwitches: { allowed: [], blocked: [], off: [] },
      },
    });
    const facts2 = kindAccountFacts({ kind: "pdf-reading", authStore: store });

    const v2 = batch2({ provider: "openai", model: "gpt-5" });
    expect(v2.automatic).toBe(false);
    expect(v2.reason).toBe("disabled_capability_for_pool");
    expect(facts2.modelUnserved?.({ provider: "openai", key: "openai/gpt-5" })).toBeTruthy();
  });
});

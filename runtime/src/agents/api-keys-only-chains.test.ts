import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import { selectAuthProfile } from "./auth-profiles/select.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import { setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { _routerInternals, flushRouterCaches, resolveRoute } from "./routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

// An instance with only API keys: the chains it resolves, and the way it moves
// from one account to the next and from one provider to the next. Written for
// the routable model lists plan, phase 1, and run on the code BEFORE the rule
// existed: it holds that an operator with only per-token keys keeps every
// failover it had, so the rule that keeps a key from standing in for a plan
// can never reach an instance that has no plan.

const HOUR = 60 * 60 * 1000;

function keysOnlyStore(cooled: string[] = []): AuthProfileStore {
  const now = Date.now();
  const usageStats: NonNullable<AuthProfileStore["usageStats"]> = {};
  for (const id of cooled) {
    usageStats[id] = { usageCooldownUntil: now + HOUR, usageCooldownReason: "rate-limit-burst" };
  }
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-a1" }, // secret-scan-ok
      "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a2" }, // secret-scan-ok
      "openai:default": { type: "api_key", provider: "openai", key: "sk-o1" }, // secret-scan-ok
    },
    order: { anthropic: ["anthropic:default", "anthropic:work"] },
    usageStats,
  };
}

describe("an instance with only API keys: its accounts", () => {
  it("walks one provider's keys in the order the operator set", () => {
    expect(resolveAuthProfileOrder({ store: keysOnlyStore(), provider: "anthropic" })).toEqual([
      "anthropic:default",
      "anthropic:work",
    ]);
  });

  it("puts a cooling key behind its sibling and still lists it", () => {
    expect(resolveAuthProfileOrder({ store: keysOnlyStore(["anthropic:default"]), provider: "anthropic" })).toEqual([
      "anthropic:work",
      "anthropic:default",
    ]);
  });

  it("moves to the next key when the first has been tried", () => {
    const first = selectAuthProfile({ store: keysOnlyStore(), provider: "anthropic" });
    expect(first.profileId).toBe("anthropic:default");
    const next = selectAuthProfile({
      store: keysOnlyStore(),
      provider: "anthropic",
      exclude: new Set(["anthropic:default"]),
    });
    expect(next.profileId).toBe("anthropic:work");
  });

  it("reports every key cooling when none is free", () => {
    const sel = selectAuthProfile({
      store: keysOnlyStore(["anthropic:default", "anthropic:work"]),
      provider: "anthropic",
    });
    expect(sel.allInCooldown).toBe(true);
    expect(sel.order).toEqual(["anthropic:default", "anthropic:work"]);
  });
});

function chainOf(route: ReturnType<typeof resolveRoute>): string[] {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

describe("an instance with only API keys: the router's chains", () => {
  let stateDir: string;
  let restoreEnv: (() => void) | undefined;

  function prime(): void {
    _routerInternals.primedCatalogForTests = {
      known: new Set(["anthropic/flag-a", "openai/flag-o", "google/flag-g"]),
      capabilities: new Map(),
      contextWindows: new Map(),
      inputs: new Map(),
      firstModelByProvider: new Map([
        ["anthropic", "flag-a"],
        ["openai", "flag-o"],
        ["google", "flag-g"],
      ]),
      signature: "keys-only-fixture",
    };
  }

  beforeEach(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keys-only-router-"));
    stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    restoreEnv = () => {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    };
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
    prime();
    for (const id of ["anthropic", "openai", "google"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    saveAuthProfileStore(keysOnlyStore());
    flushRouterCaches();
    prime();
  });

  afterEach(() => {
    restoreEnv?.();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
  });

  it("leads with every connected provider's flagship, in the discovery order, when nothing is written", () => {
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("platform");
    expect(chainOf(route)).toEqual(["anthropic/flag-a", "openai/flag-o", "google/flag-g"]);
  });

  it("follows the operator's provider order in the implicit default", () => {
    writeRoutingTable({ providerOrder: ["google", "openai"] });
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(chainOf(route)).toEqual(["google/flag-g", "openai/flag-o", "anthropic/flag-a"]);
  });

  it("serves a default chain the operator wrote, key providers and all", () => {
    writeRoutingTable({ default: { models: ["openai/flag-o", "anthropic/flag-a"] } });
    flushRouterCaches();
    prime();
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(route.primary && `${route.primary.provider}/${route.primary.model}`).toBe("openai/flag-o");
    expect(route.fallbacks).toEqual(["anthropic/flag-a"]);
    expect(route.dropped ?? []).toEqual([]);
  });
});

describe("an instance with only API keys: the fallback walk", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  it("moves from a provider whose key failed to the next provider's key", async () => {
    await withStateDirEnv("keys-only-walk-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(keysOnlyStore(), agentDir);
      const cfg = makeModelFallbackCfg({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai/gpt-6-sol"] } } },
      } as never);
      const tried: string[] = [];
      const run = vi.fn(async (provider: string, model: string) => {
        tried.push(`${provider}/${model}`);
        if (provider === "anthropic") {
          throw new FailoverError("rate limited", { reason: "rate_limit", provider, model });
        }
        return "ok";
      });
      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-5",
        agentDir,
        run,
      });
      expect(result.result).toBe("ok");
      expect(tried).toEqual(["anthropic/claude-opus-5", "openai/gpt-6-sol"]);
    });
  });

  it("skips a provider whose every key is cooling and serves from the next", async () => {
    await withStateDirEnv("keys-only-walk-cooled-", async ({ stateDir }) => {
      const agentDir = path.join(stateDir, "agent");
      fs.mkdirSync(agentDir, { recursive: true });
      saveAuthProfileStore(keysOnlyStore(["anthropic:default", "anthropic:work"]), agentDir);
      const cfg = makeModelFallbackCfg({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai/gpt-6-sol"] } } },
      } as never);
      const tried: string[] = [];
      const run = vi.fn(async (provider: string, model: string) => {
        tried.push(`${provider}/${model}`);
        return "ok";
      });
      await runWithModelFallback({ cfg, provider: "anthropic", model: "claude-opus-5", agentDir, run });
      expect(tried.at(-1)).toBe("openai/gpt-6-sol");
    });
  });
});

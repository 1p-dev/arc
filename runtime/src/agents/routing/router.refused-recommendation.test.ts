import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../auth-profiles/types.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import { writeAccountPool } from "./pools-store.js";
import { setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const loadModelCatalog = vi.fn();

vi.mock("../model-catalog.runtime.js", () => ({
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));

const {
  _routerInternals,
  flushRouterCaches,
  markRouteModelUnavailable,
  nearestOfferedModel,
  primeRouterCatalog,
  recommendedModelAfterRefusal,
  resolveRoute,
} = await import("./router.js");

/**
 * What the implicit default leads with once a provider refuses its recommended model or lists it for no account.
 * `before` is the model it recommended until then. The rows are listed in an order that says nothing about them, and a
 * dearer and a weaker one stand on either side, so an answer by position or by strength alone is wrong.
 */
const price = (input: number) => ({ input, output: input * 5, cacheRead: input / 20, cacheWrite: input * 2 });
const row = (id: string, power: number, input: number, releasedAt: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  provider: "anthropic",
  capabilities: { agentic: "native" },
  grades: { provider: { power, speed: 4 } },
  cost: price(input),
  releasedAt,
  ...extra,
});
const ROWS = [
  row("weaker", 5, 1, "2026-12-03"),
  row("dearer", 10, 8, "2026-12-02"),
  row("older", 10, 4, "2026-07-01"),
  row("before", 10, 4, "2026-09-01"),
  row("newest", 10, 4, "2026-12-01", { recommended: true }),
  { ...row("other", 10, 4, "2026-12-01", { recommended: true }), provider: "openai" },
];

const KEY = (provider: string): AuthProfileCredential => ({ type: "api_key", provider, key: "test-key" }); // secret-scan-ok: inert fixture
const routerAccount = (ref: string, servedModels: string[]): AuthProfileCredential => ({
  type: "api_key",
  provider: "anthropic",
  key: "router-test-key", // secret-scan-ok: inert fixture
  accountKind: "subscription",
  servedModels,
  servedKinds: ["chat"],
  via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: ref, ref, label: "CLIProxyAPI" },
});

/** The accounts, each used in Arc and automatically unless `accountPlace` says otherwise. */
function accountStore(
  profiles: Record<string, AuthProfileCredential>,
  accountPlace: AuthProfileStore["accountPlace"] = {},
): AuthProfileStore {
  const ids = Object.keys(profiles);
  const at = "2026-12-01T00:00:00Z";
  return {
    version: 1,
    profiles,
    accountPlace: { ...Object.fromEntries(ids.map((id) => [id, "routable"])), ...accountPlace },
    arcUse: Object.fromEntries(ids.map((id) => [id, { allowed: true, by: "operator", at }])),
    ownerBilling: Object.fromEntries(
      ids.map((id) => [id, { default: { mode: "flat_rate", by: "operator", at }, models: {} }]),
    ),
  } as AuthProfileStore;
}

let dir: string;

function connect(
  profiles: Record<string, AuthProfileCredential>,
  pool = Object.keys(profiles),
  accountPlace: AuthProfileStore["accountPlace"] = {},
): void {
  saveAuthProfileStore(accountStore(profiles, accountPlace));
  writeAccountPool({
    id: "default",
    name: "Default",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: pool,
  });
  flushRouterCaches({ keepPrimedCatalog: true });
}

function chain(): string[] {
  const route = resolveRoute({ cfg: {}, context: {} });
  return route.primary ? [`${route.primary.provider}/${route.primary.model}`, ...route.fallbacks] : [];
}

beforeEach(async () => {
  setLoggerOverride({ level: "silent" });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-refused-recommendation-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(dir, ".1p"));
  clearRuntimeAuthProfileStoreSnapshots();
  clearModelAccountRefusals();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    connectionHealth: () => ({ healthy: true }),
  } as unknown as VirtualAccountAdapter);
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(ROWS);
  await primeRouterCatalog();
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
  _routerInternals.primedCatalogForTests = null;
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  clearRuntimeAuthProfileStoreSnapshots();
  clearModelAccountRefusals();
  vi.unstubAllEnvs();
  setLoggerOverride(null);
  resetLogger();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the recommended model once its provider refuses it", () => {
  it("gives way to the provider's most capable model at no higher price, ahead of any other provider", () => {
    connect({ "anthropic:key": KEY("anthropic"), "openai:key": KEY("openai") });
    expect(chain()).toEqual(["anthropic/newest", "openai/other"]);
    markRouteModelUnavailable("anthropic", "newest");
    expect(chain()).toEqual(["anthropic/before", "openai/other"]);
    markRouteModelUnavailable("anthropic", "before");
    expect(chain()).toEqual(["anthropic/older", "openai/other"]);
    markRouteModelUnavailable("anthropic", "older");
    expect(chain()).toEqual(["anthropic/weaker", "openai/other"]);
  });

  it("gives way when no usable account in the pool offers it, and only then", () => {
    connect({ "anthropic:a1": routerAccount("a1", ["before", "weaker"]) });
    expect(chain()).toEqual(["anthropic/before"]);
    connect({ "anthropic:a1": routerAccount("a1", ["before"]), "anthropic:a2": routerAccount("a2", ["newest"]) });
    expect(chain()).toEqual(["anthropic/newest"]);
    // The account that lists it is outside the pool.
    connect({ "anthropic:a1": routerAccount("a1", ["before"]), "anthropic:a2": routerAccount("a2", ["newest"]) }, [
      "anthropic:a1",
    ]);
    expect(chain()).toEqual(["anthropic/before"]);
  });

  it("does not wait for an account that is used only when it is picked", () => {
    connect({ "anthropic:a1": routerAccount("a1", ["before"]), "anthropic:key": KEY("anthropic") }, undefined, {
      "anthropic:key": "not_routable",
    });
    expect(chain()).toEqual(["anthropic/before"]);
  });

  it("gives way when every account refused it, not when one did", () => {
    connect({ "anthropic:one": KEY("anthropic"), "anthropic:two": KEY("anthropic") });
    noteModelRefusedByAccount({ provider: "anthropic", modelId: "newest", profileId: "anthropic:one" });
    expect(chain()).toEqual(["anthropic/newest"]);
    noteModelRefusedByAccount({ provider: "anthropic", modelId: "newest", profileId: "anthropic:two" });
    expect(chain()).toEqual(["anthropic/before"]);
  });

  it("never gives way to a model the operator ignored, and an ignored recommendation still rests the provider", () => {
    connect({ "anthropic:key": KEY("anthropic"), "openai:key": KEY("openai") });
    setModelIgnored("anthropic/before", true);
    markRouteModelUnavailable("anthropic", "newest");
    expect(chain()).toEqual(["anthropic/older", "openai/other"]);
    setModelIgnored("anthropic/newest", true);
    expect(chain()).toEqual(["openai/other"]);
  });
});

describe("recommendedModelAfterRefusal", () => {
  const ref = { provider: "anthropic", model: "newest" };

  it("names the model the next route leads with, once the refusal is recorded", () => {
    connect({ "anthropic:key": KEY("anthropic") });
    const next = recommendedModelAfterRefusal({ cfg: {}, context: {}, ref });
    expect(next?.()).toBeUndefined();
    markRouteModelUnavailable("anthropic", "newest");
    expect(next?.()).toEqual({ provider: "anthropic", model: "before" });
  });

  it("answers nothing for a model a saved default or a rule chose, or one that is not the recommendation", () => {
    connect({ "anthropic:key": KEY("anthropic") });
    expect(
      recommendedModelAfterRefusal({ cfg: {}, context: {}, ref: { provider: "anthropic", model: "before" } }),
    ).toBeUndefined();
    writeRoutingTable({ default: { models: ["anthropic/newest"] } });
    expect(recommendedModelAfterRefusal({ cfg: {}, context: {}, ref })).toBeUndefined();
    writeRoutingTable({
      rules: [{ id: "main", when: [{ provider: "agent", value: "main" }], use: { models: ["anthropic/newest"] } }],
    });
    expect(recommendedModelAfterRefusal({ cfg: {}, context: { agentId: "main" }, ref })).toBeUndefined();
  });

  it("never names another provider", () => {
    connect({
      "anthropic:a1": routerAccount("a1", ["newest"]),
      "openai:key": KEY("openai"),
    });
    const next = recommendedModelAfterRefusal({ cfg: {}, context: {}, ref });
    markRouteModelUnavailable("anthropic", "newest");
    expect(next?.()).toBeUndefined();
    expect(chain()).toEqual(["openai/other"]);
  });
});

describe("nearestOfferedModel", () => {
  it("is the closest model the pick's own provider offers, or none", () => {
    const store = (served: string[]) => accountStore({ "anthropic:a1": routerAccount("a1", served) });
    connect({ "anthropic:a1": routerAccount("a1", ["older", "weaker"]) });
    const pick = { cfg: {}, poolId: "default", provider: "anthropic", model: "newest" };
    expect(nearestOfferedModel({ ...pick, store: store(["older", "weaker"]) })).toEqual({
      provider: "anthropic",
      model: "older",
    });
    expect(nearestOfferedModel({ ...pick, store: store(["dearer"]) })).toBeUndefined();
    expect(nearestOfferedModel({ ...pick, model: "retired", store: store(["older"]) })).toBeUndefined();
  });
});

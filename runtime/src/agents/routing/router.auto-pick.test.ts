import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "./pools-store.js";
import { _routerInternals, autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { setModelIgnored, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

/**
 * An Auto pick (`{ auto: true }`) marks the chats a rule or the default serves
 * for Auto, which asks the decision model for their model once (agents/
 * auto-model). The route still answers with routing's own model meanwhile:
 * the pick's listed models when it has some, else what the context gets
 * without it. A per-chat route is its own answer and never an Auto pick.
 */

const FLAGSHIP = fixtureModel("api-flagship");
const THINKER = fixtureModel("api-thinker");

function freshStores(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-auto-pick-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

function prime(): void {
  _routerInternals.primedCatalogForTests = {
    known: new Set([FLAGSHIP.ref, THINKER.ref]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map([[FLAGSHIP.provider, FLAGSHIP.id]]),
    signature: "auto-pick-fixture",
  };
}

describe("an Auto pick in routing", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    freshStores();
    upsertProvider({ id: FLAGSHIP.provider, type: FLAGSHIP.provider, enabled: true, discovery: false }, "operator");
    flushRouterCaches();
    prime();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
  });

  it("serves a rule's listed models meanwhile and narrows Auto to them", () => {
    writeRoutingTable({
      rules: [
        {
          id: "coder",
          when: [{ provider: "agent", value: "coder" }],
          use: { auto: true, models: [THINKER.ref, FLAGSHIP.ref] },
        },
      ],
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.source).toBe("rule");
    expect(route.primary).toEqual({ provider: THINKER.provider, model: THINKER.id });
    expect(route.autoPick).toEqual({ models: [THINKER.ref, FLAGSHIP.ref], ruleId: "coder" });
  });

  it("leaves a rule with no models to the routing below it, and still marks the chat", () => {
    writeRoutingTable({
      rules: [{ id: "auto-all", when: [{ provider: "agent", value: "coder" }], use: { auto: true } }],
      default: { models: [THINKER.ref] },
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.source).toBe("default");
    expect(route.primary).toEqual({ provider: THINKER.provider, model: THINKER.id });
    expect(route.autoPick).toEqual({ models: [], ruleId: "auto-all" });
  });

  it("marks every chat the default serves when the default is an Auto pick", () => {
    writeRoutingTable({ default: { auto: true } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: FLAGSHIP.provider, model: FLAGSHIP.id });
    expect(route.autoPick).toEqual({ models: [] });
  });

  it("leaves a rule whose listed models are all skipped to the next matching rule", () => {
    setModelIgnored(THINKER.ref, true);
    const when = [{ provider: "agent", value: "coder" }];
    const limited = { id: "limited", when, use: { auto: true as const, models: [THINKER.ref] } };
    writeRoutingTable({
      rules: [limited, { id: "next", when, use: { auto: true, models: [FLAGSHIP.ref] } }],
      default: { auto: true },
    });
    const toAuto = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(toAuto.matchedRuleId).toBe("next");
    expect(toAuto.autoPick).toEqual({ models: [FLAGSHIP.ref], ruleId: "next" });

    writeRoutingTable({ rules: [limited, { id: "plain", when, use: { models: [FLAGSHIP.ref] } }] });
    const toPlain = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(toPlain.matchedRuleId).toBe("plain");
    expect(toPlain.autoPick).toBeUndefined();
  });

  it("leaves a rule whose listed models are all skipped to the default, and keeps its limit for Auto", () => {
    setModelIgnored(THINKER.ref, true);
    writeRoutingTable({
      rules: [
        {
          id: "limited",
          when: [{ provider: "agent", value: "coder" }],
          use: { auto: true, models: [THINKER.ref] },
        },
      ],
      default: { models: [FLAGSHIP.ref] },
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.source).toBe("default");
    expect(route.primary).toEqual({ provider: FLAGSHIP.provider, model: FLAGSHIP.id });
    expect(route.autoPick).toEqual({ models: [THINKER.ref], ruleId: "limited" });
  });

  it("keeps the default's limit when all its listed models are skipped", () => {
    setModelIgnored(THINKER.ref, true);
    writeRoutingTable({ default: { auto: true, models: [THINKER.ref] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("platform");
    expect(route.primary).toEqual({ provider: FLAGSHIP.provider, model: FLAGSHIP.id });
    expect(route.autoPick).toEqual({ models: [THINKER.ref] });
  });

  it("keeps a pool's limit when all its listed models are skipped", () => {
    setModelIgnored(THINKER.ref, true);
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "auto", models: [THINKER.ref] },
    });
    writeRoutingTable({ default: { models: [FLAGSHIP.ref] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(route.autoPick).toEqual({ models: [THINKER.ref] });
  });

  it("is not an Auto pick for a context an ordinary rule matches first", () => {
    writeRoutingTable({
      rules: [{ id: "plain", when: [{ provider: "agent", value: "coder" }], use: { models: [THINKER.ref] } }],
      default: { auto: true },
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.matchedRuleId).toBe("plain");
    expect(route.autoPick).toBeUndefined();
  });

  it("is never an Auto pick for a chat with its own route", () => {
    writeRoutingTable({ default: { auto: true } });
    const route = resolveRoute({ cfg: {}, context: { sessionRouting: { models: [THINKER.ref] } } });
    expect(route.source).toBe("session");
    expect(route.autoPick).toBeUndefined();
  });

  it("scopes Auto strictly to the active pool and returns empty when chat is disabled in that pool", () => {
    writeAccountPool({
      id: "image-only",
      name: "Image Only",
      isDefault: false,
      accountOrder: [],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });
    const scoped = autoProvidersInRoutingOrder(
      {},
      { resolvedPool: { poolId: "image-only", source: "session_explicit" } },
    );
    expect(scoped.providers).toEqual([]);
    expect(scoped.routable({ provider: FLAGSHIP.provider, model: FLAGSHIP.id })).toBe(false);
  });
});

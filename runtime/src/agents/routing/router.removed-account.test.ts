/**
 * A routing entry that names its account by `@profile` (Use in Arc, T-1206, plan section 05): when the account is
 * removed (the router sync dropped `…:via:cliproxy:a2`, and 11 rules and the default chain still
 * named it), the entry is passed over as `account_removed`, never as "not in the model catalogue", and its model is
 * never marked unavailable. When the account is only switched off in Arc, the entry stays and is passed over as
 * `not_used_in_arc`; turned back on, it serves again as written. Both answers follow the credential store at once: the
 * compiled routes are keyed on its generation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { writeAccountPool } from "./pools-store.js";
import { cleanRoutingOfRemovedProvider } from "./removed-account-entries.js";
import { recordRemovedAccounts } from "./removed-accounts.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute, setRemovedFallbackNoticeListener } from "./router.js";
import {
  activateRoute,
  deactivateRoute,
  flagModelUnavailable,
  readRoutingTable,
  readUnavailableModelKeys,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "./store.js";

const held = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as {
    version: number;
    profiles: Record<string, Record<string, unknown>>;
    arcUse?: Record<string, { allowed: boolean; by: string; at: string }>;
  },
}));
const loadModelCatalog = vi.hoisted(() => vi.fn());
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => held.store,
}));

const { clearRuntimeAuthProfileStoreSnapshots } = await import("../auth-profiles/store.js");

const ROWS = [
  { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "vendor-on", id: "model-y", contextWindow: 200_000, input: ["text"], recommended: true },
];

const REMOVED = "vendor-off:via:cliproxy:a2";
// The vendor's models came only from the removed router copy: the catalogue has no row for it.
const REMOVED_ENTRY = `vendor-off/model-x@${REMOVED}[high]`;
const OFF = "vendor-on:plan";
const OFF_ENTRY = `vendor-on/model-y@${OFF}`;

async function freshStores(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-removed-account-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(ROWS);
  await primeRouterCatalog({});
}

/** A credential-store write in this process: what the compiled routes are keyed on. */
function storeWritten(): void {
  clearRuntimeAuthProfileStoreSnapshots();
}

afterEach(() => {
  setRemovedFallbackNoticeListener();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  held.store = { version: 1, profiles: {} };
});

describe("a routing entry naming a removed account", () => {
  it("is passed over as account_removed, and its model is never marked unavailable", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "openai:default": { type: "api_key", provider: "openai" },
        // The vendor still counts as connected through a sign-in on a computer.
        "vendor-off:node-1": { type: "machine", provider: "vendor-off", nodeId: "node-1" },
      },
    };
    storeWritten();
    writeRoutingTable({
      default: { models: ["anthropic/claude-test-opus[high]", REMOVED_ENTRY, "openai/gpt-test-4[high]"] },
    });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary?.provider).toBe("anthropic");
    const dropped = route.dropped ?? [];
    expect(dropped).toContainEqual({ ref: `vendor-off/model-x@${REMOVED}`, reason: "account_removed" });
    expect(dropped.some((row) => row.reason === "not_in_catalog")).toBe(false);
    expect(readUnavailableModelKeys().has("vendor-off/model-x")).toBe(false);
    // The rule itself is not rewritten by routing: cleaning is the removal's (removed-account-entries.ts).
    expect(readRoutingTable().default).toEqual({
      models: ["anthropic/claude-test-opus[high]", REMOVED_ENTRY, "openai/gpt-test-4[high]"],
    });
  });

  it("reads removed as soon as the account leaves the store, with the routes already compiled", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "vendor-on:other": { type: "oauth", provider: "vendor-on" },
        [OFF]: { type: "oauth", provider: "vendor-on" },
      },
    };
    storeWritten();
    writeRoutingTable({ default: { models: ["anthropic/claude-test-opus", OFF_ENTRY] } });
    const before = resolveRoute({ cfg: {}, context: {} });
    expect((before.dropped ?? []).some((row) => row.reason === "account_removed")).toBe(false);

    const { [OFF]: _gone, ...rest } = held.store.profiles;
    held.store = { ...held.store, profiles: rest };
    storeWritten();
    const after = resolveRoute({ cfg: {}, context: {} });
    expect(after.dropped ?? []).toContainEqual({ ref: OFF_ENTRY, reason: "account_removed" });
  });
});

describe("a routing entry naming an account off in Arc", () => {
  it("stays in the rule, is passed over as not_used_in_arc, and serves again once turned back on", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        [OFF]: { type: "oauth", provider: "vendor-on" },
      },
      arcUse: { [OFF]: { allowed: false, by: "operator", at: "2026-12-06T18:00:00.000Z" } },
    };
    storeWritten();
    writeRoutingTable({ default: { models: ["anthropic/claude-test-opus", OFF_ENTRY] } });

    const off = resolveRoute({ cfg: {}, context: {} });
    expect(off.dropped ?? []).toContainEqual({ ref: OFF_ENTRY, reason: "not_used_in_arc" });
    expect(off.fallbacks).not.toContain(OFF_ENTRY);
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-test-opus", OFF_ENTRY] });

    held.store = {
      ...held.store,
      arcUse: { [OFF]: { allowed: true, by: "operator", at: "2026-12-06T18:05:00.000Z" } },
    };
    storeWritten();
    const on = resolveRoute({ cfg: {}, context: {} });
    expect((on.dropped ?? []).some((row) => row.ref === OFF_ENTRY)).toBe(false);
    expect(on.fallbacks).toContain(OFF_ENTRY);
  });
});

describe("removed_accounts record fail-closed rules", () => {
  it("matched rule with a removed primary (with record) returns noRoute with a fix line and does not fall through", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "openai:default": { type: "api_key", provider: "openai" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      rules: [
        {
          id: "coding",
          when: [{ provider: "agent", value: "coder" }],
          use: { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
        },
        {
          id: "coding-fallback",
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["openai/gpt-test-4"] },
        },
      ],
      default: { models: ["anthropic/claude-test-opus"] },
    });

    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.source).toBe("none");
    expect(route.primary).toBeUndefined();
    expect(route.source === "none" && route.removedAccountRefused).toBe(true);
    expect(route.source === "none" ? route.reason : "").toContain('Rule "coding"');
    expect(route.source === "none" ? route.reason : "").toContain("2026-12-21");
    expect(route.source === "none" ? route.reason : "").toContain("Edit rule coding in Routing.");
  });

  it("emptied single-entry rule and default chain with a removed primary refuse instead of falling to lower tiers or platform default", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "provider-disconnect", Date.UTC(2026, 11, 20));
    writeRoutingTable({
      rules: [{ id: "only-dead", when: [{ provider: "agent", value: "a1" }], use: { models: [REMOVED_ENTRY] } }],
      default: { models: [REMOVED_ENTRY] },
    });

    const ruleRoute = resolveRoute({ cfg: {}, context: { agentId: "a1" } });
    expect(ruleRoute.source).toBe("none");
    expect(ruleRoute.source === "none" && ruleRoute.removedAccountRefused).toBe(true);
    expect(ruleRoute.source === "none" ? ruleRoute.reason : "").toContain("Edit rule only-dead in Routing.");

    const defaultRoute = resolveRoute({ cfg: {}, context: { agentId: "other" } });
    expect(defaultRoute.source).toBe("none");
    expect(defaultRoute.source === "none" && defaultRoute.removedAccountRefused).toBe(true);
    expect(defaultRoute.source === "none" ? defaultRoute.reason : "").toContain("Edit the default chain in Routing.");
  });

  it("missing primary without a removal record behaves as today (falls through to fallback/default)", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    writeRoutingTable({
      rules: [
        {
          id: "unrecorded",
          when: [{ provider: "agent", value: "coder" }],
          use: { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
        },
      ],
    });

    const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(route.source).toBe("rule");
    expect(route.primary?.provider).toBe("anthropic");
  });

  it("removed fallback entry (non-first) keeps compile skip and fires one operator notice naming the rule", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      rules: [
        {
          id: "my-rule",
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["anthropic/claude-test-opus", REMOVED_ENTRY] },
        },
      ],
    });
    const notices: Array<{ message: string; ruleId?: string; profileId: string }> = [];
    setRemovedFallbackNoticeListener((notice) => {
      notices.push(notice);
    });

    const first = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    const second = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
    expect(first.source).toBe("rule");
    expect(first.primary?.provider).toBe("anthropic");
    expect(first.dropped ?? []).toContainEqual({ ref: `vendor-off/model-x@${REMOVED}`, reason: "account_removed" });
    expect(second.source).toBe("rule");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.ruleId).toBe("my-rule");
    expect(notices[0]?.message).toContain('Routing rule "my-rule"');
    expect(notices[0]?.message).toContain("Edit rule my-rule in Routing.");
  });

  it("ignores deprecated agents.list[].model config key so live default routing is not blocked by a stale legacy entry", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      default: { models: ["anthropic/claude-test-opus"] },
    });
    const cfg = {
      agents: {
        list: [{ id: "planner", model: { primary: `vendor-off/model-x@${REMOVED}` } }],
      },
    };

    const route = resolveRoute({ cfg: cfg as never, context: { agentId: "planner" } });
    expect(route.source).toBe("default");
    expect(route.primary?.provider).toBe("anthropic");
  });

  it("session route and route activation with a removed primary refuse instead of falling through", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      default: { models: ["anthropic/claude-test-opus"] },
    });

    const sessionRoute = resolveRoute({
      cfg: {},
      context: {
        sessionId: "s-removed-session-route",
        sessionRouting: { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
      },
    });
    expect(sessionRoute.source).toBe("none");
    expect(sessionRoute.source === "none" && sessionRoute.removedAccountRefused).toBe(true);
    expect(sessionRoute.source === "none" ? sessionRoute.reason : "").toContain("This chat's route starts with");
    expect(sessionRoute.source === "none" ? sessionRoute.reason : "").toContain(
      "Pick another model for this chat in the model picker.",
    );

    activateRoute({
      sessionKey: "s-removed-activation",
      use: { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
      owner: "test",
    });
    try {
      const activationRoute = resolveRoute({
        cfg: {},
        context: { sessionId: "s-removed-activation" },
      });
      expect(activationRoute.source).toBe("none");
      expect(activationRoute.source === "none" && activationRoute.removedAccountRefused).toBe(true);
      expect(activationRoute.source === "none" ? activationRoute.reason : "").toContain(
        "This chat's active route starts with",
      );
    } finally {
      deactivateRoute({ sessionKey: "s-removed-activation" });
    }
  });

  it("pool strategy with a removed primary names the pool fix instead of a rule", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
      },
    };
    storeWritten();
    recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      lists: {
        "team-list": { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
      },
      default: { models: ["anthropic/claude-test-opus"] },
    });
    writeAccountPool({
      id: "team-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: ["anthropic:default"],
      strategy: { kind: "profile", profileId: "team-list" },
    });

    const route = resolveRoute({
      cfg: {},
      context: { poolId: "team-pool", sessionPoolAssignedBy: "operator" },
    });
    expect(route.source).toBe("none");
    expect(route.source === "none" && route.removedAccountRefused).toBe(true);
    expect(route.source === "none" ? route.reason : "").toContain('Pool "Team Pool" starts with');
    expect(route.source === "none" ? route.reason : "").toContain("Edit pool Team Pool in Routing.");
    expect(route.source === "none" ? route.reason : "").not.toContain("Edit rule ");
  });

  it("single-store mode off ignores removal records in routing", async () => {
    await freshStores();
    const prev = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    try {
      held.store = {
        version: 1,
        profiles: {
          "anthropic:default": { type: "oauth", provider: "anthropic" },
        },
      };
      storeWritten();
      recordRemovedAccounts([REMOVED], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        default: { models: [REMOVED_ENTRY, "anthropic/claude-test-opus"] },
      });

      const route = resolveRoute({ cfg: {}, context: {} });
      expect(route.source).toBe("default");
    } finally {
      if (prev === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prev;
      }
      recheckAuthSingleStoreEnabled();
      flushRouterCaches();
    }
  });
});

describe("a chain's first entry after its provider's last account was removed", () => {
  const CODER = { agentId: "coder" };
  const OPENAI = { "openai:default": { type: "api_key", provider: "openai" } };
  const coderRule = (models: string[]) => ({
    id: "coding",
    when: [{ provider: "agent", value: "coder" }],
    use: { models },
  });

  /** The install after its only account was removed: no account is stored. */
  async function onlyAccountRemoved(recorded: string | undefined): Promise<void> {
    await freshStores();
    storeWritten();
    if (recorded) {
      recordRemovedAccounts([recorded], "operator", Date.UTC(2026, 11, 21));
    }
  }

  it("stays when it names the removed account, so the rule refuses until that account is stored again", async () => {
    await onlyAccountRemoved(OFF);
    writeRoutingTable({ rules: [coderRule([`${OFF_ENTRY}[high]`, "vendor-on/model-z", "openai/gpt-test-4"])] });

    await cleanRoutingOfRemovedProvider(["vendor-on"]);
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: [`${OFF_ENTRY}[high]`, "openai/gpt-test-4"] });

    held.store = { version: 1, profiles: { ...OPENAI } };
    storeWritten();
    const refused = resolveRoute({ cfg: {}, context: CODER });
    expect(refused.source === "none" && refused.removedAccountRefused).toBe(true);
    expect(refused.source === "none" ? refused.reason : "").toContain('Rule "coding"');

    held.store = { version: 1, profiles: { ...OPENAI, [OFF]: { type: "oauth", provider: "vendor-on" } } };
    storeWritten();
    const served = resolveRoute({ cfg: {}, context: CODER });
    expect(served.primary).toEqual({ provider: "vendor-on", model: "model-y" });
  });

  it("stays stopped when a later entry in the same rule is flagged model_not_found", async () => {
    await onlyAccountRemoved(OFF);
    held.store = { version: 1, profiles: { ...OPENAI } };
    storeWritten();
    writeRoutingTable({ rules: [coderRule([OFF_ENTRY, "openai/gpt-test-4"])] });
    flagModelUnavailable({ modelKey: "openai/gpt-test-4", reason: "model_not_found", catalogSignature: "" });
    flushRouterCaches();

    const route = resolveRoute({ cfg: {}, context: CODER });
    expect(route.source).toBe("none");
    expect(route.source === "none" && route.removedAccountRefused).toBe(true);
    expect(route.primary).toBeUndefined();
  });

  it("counts as unchanged, and its model keeps its flag", async () => {
    await onlyAccountRemoved(OFF);
    writeRoutingTable({
      rules: [coderRule([OFF_ENTRY, "vendor-on/model-z"])],
      default: { models: [OFF_ENTRY, "openai/gpt-test-4"] },
    });
    for (const modelKey of ["vendor-on/model-y", "vendor-on/model-z"]) {
      flagModelUnavailable({ modelKey, reason: "not_in_catalog", catalogSignature: "s" });
    }

    expect(await cleanRoutingOfRemovedProvider(["vendor-on"])).toMatchObject({
      rules: ["coding"],
      defaultChain: false,
      chains: 1,
      flagsCleared: ["vendor-on/model-z"],
    });
    expect(await cleanRoutingOfRemovedProvider(["vendor-on"])).toBeUndefined();
  });

  it.each([
    ["names no account", "vendor-on/model-y", OFF, "vendor-on"],
    ["names an account with no removal record", OFF_ENTRY, undefined, "vendor-on"],
    ["names a router's account", REMOVED_ENTRY, REMOVED, "vendor-off"],
  ])("goes when it %s, and the rule goes on with its next entry", async (_label, first, recorded, provider) => {
    await onlyAccountRemoved(recorded);
    writeRoutingTable({ rules: [coderRule([first, "openai/gpt-test-4"])] });

    await cleanRoutingOfRemovedProvider([provider]);
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: ["openai/gpt-test-4"] });

    held.store = { version: 1, profiles: { ...OPENAI } };
    storeWritten();
    const route = resolveRoute({ cfg: {}, context: CODER });
    expect(route).toMatchObject({ source: "rule", primary: { provider: "openai", model: "gpt-test-4" } });
  });
});

describe("an Auto pick limited to models of a removed provider", () => {
  const LIMITED = { auto: true as const, models: ["vendor-on/model-y", "vendor-on/model-z"] };

  async function providerRemoved(table: Parameters<typeof writeRoutingTable>[0]): Promise<void> {
    await freshStores();
    held.store = { version: 1, profiles: { "openai:default": { type: "api_key", provider: "openai" } } };
    storeWritten();
    writeRoutingTable(table);
    await cleanRoutingOfRemovedProvider(["vendor-on"]);
  }

  it("ends as an empty rule, and the default answers without Auto", async () => {
    await providerRemoved({
      rules: [{ id: "review", when: [{ provider: "agent", value: "reviewer" }], use: LIMITED }],
      default: { models: ["openai/gpt-test-4"] },
    });
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: [] });

    const route = resolveRoute({ cfg: {}, context: { agentId: "reviewer" } });
    expect(route).toMatchObject({ source: "default", primary: { provider: "openai", model: "gpt-test-4" } });
    expect(route.autoPick).toBeUndefined();
  });

  it("ends as an empty default", async () => {
    await providerRemoved({ default: LIMITED });
    expect(readRoutingTable().default).toEqual({ models: [] });
  });

  it.each([
    ["stays limited to the models it has left", [...LIMITED.models, "openai/gpt-test-4"], ["openai/gpt-test-4"]],
    ["stays as it is with no limit", undefined, undefined],
  ])("%s", async (_label, models, left) => {
    await providerRemoved({ default: { auto: true, ...(models ? { models } : {}) } });
    expect(readRoutingTable().default).toEqual({ auto: true, ...(left ? { models: left } : {}) });
  });
});

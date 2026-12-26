/**
 * Routing cleaned of a removed account's `@profile` entries (Use in Arc, T-1206, plan section 05): rules, lists and the
 * default chain lose them, the "not in the catalogue" flags they alone caused go, and an entry naming an account that
 * is only off in Arc stays. The shapes are samples: 11 rules naming the removed router copy
 * second, and the default chain naming it twice.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import {
  lookupMigratedModelRef,
  lookupMigratedProfile,
  writeMigratedModelRefs,
  writeMigratedProfiles,
} from "./migration-redirects.js";
import {
  accountsNamedInRouting,
  chainEntryProfile,
  cleanRoutingAfterAccountsRemoved,
  cleanRoutingAfterProviderRemoved,
  cleanRoutingOfAccountsNotInStore,
  cleanRoutingOfRemovedAccounts,
  cleanRoutingOfRemovedProvider,
  routingNamingAccounts,
  upstreamProvidersOfVirtualProfiles,
  withoutEntriesForProviders,
  withoutEntriesNaming,
} from "./removed-account-entries.js";
import { recordRemovedAccounts } from "./removed-accounts.js";
import {
  flagModelUnavailable,
  readKindOrder,
  readModelSwitches,
  readRoutingTable,
  readUnavailableModels,
  setModelIgnored,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindOrder,
  writeRoutingTable,
} from "./store.js";

const REMOVED = "vendor-off:via:cliproxy:a2";
const OFF = "vendor-on:plan";
const RULE_IDS = ["coding-scope", "agent-arc-manager", "agent-planner"];

function maiShapedTable() {
  return {
    rules: [
      ...RULE_IDS.map((id) => ({
        id,
        when: [{ provider: "agent", value: id }],
        use: {
          models: [
            "anthropic/claude-opus-5-5[high]",
            `vendor-off/model-x-xhigh@${REMOVED}[high]`,
            "openai/gpt-6[high]",
          ],
        },
      })),
      { id: "agent-off", when: [{ provider: "agent", value: "off" }], use: { models: [`vendor-on/model-y@${OFF}`] } },
      { id: "agent-other", when: [{ provider: "agent", value: "other" }], use: { models: ["openai/gpt-6"] } },
      { id: "agent-list", when: [{ provider: "agent", value: "listed" }], use: { list: "with-removed" } },
    ],
    lists: { "with-removed": { models: [`vendor-off/model-x-xhigh@${REMOVED}`, "openai/gpt-6"] } },
    default: {
      auto: true,
      models: [
        "anthropic/claude-opus-5-5[high]",
        `vendor-off/model-x-xhigh@${REMOVED}[high]`,
        `vendor-off/model-z@${REMOVED}[high]`,
        "openai/gpt-6[high]",
      ],
    },
  } as const;
}

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-account-entries-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  recheckAuthSingleStoreEnabled();
});

describe("the pure parts", () => {
  it("reads an entry's account through its thinking level", () => {
    expect(chainEntryProfile(`vendor-off/model-x@${REMOVED}[high]`)).toBe(REMOVED);
    expect(chainEntryProfile("openai/gpt-6[high]")).toBeUndefined();
    expect(withoutEntriesNaming(["a/b", `a/c@${REMOVED}`], new Set([REMOVED]))).toEqual(["a/b"]);
    expect(withoutEntriesNaming(["a/b"], new Set([REMOVED]))).toBeUndefined();
  });

  it("finds the rules and the default chain that name an account, a list's rule by its list", () => {
    const table = maiShapedTable() as unknown as Parameters<typeof routingNamingAccounts>[0];
    expect(routingNamingAccounts(table, new Set([REMOVED]))).toEqual({
      rules: [...RULE_IDS, "agent-list"],
      defaultChain: true,
    });
    expect(accountsNamedInRouting(table)).toEqual(new Set([REMOVED, OFF]));
  });
});

describe("cleanRoutingOfRemovedAccounts", () => {
  it("removes the entries from rules, lists and the default chain, and keeps the rest in order", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    const cleaned = await cleanRoutingOfRemovedAccounts([REMOVED]);
    expect(cleaned?.rules).toEqual([...RULE_IDS, "agent-list"]);
    expect(cleaned?.defaultChain).toBe(true);
    const table = readRoutingTable();
    for (const id of RULE_IDS) {
      expect(table.rules?.find((rule) => rule.id === id)?.use).toEqual({
        models: ["anthropic/claude-opus-5-5[high]", "openai/gpt-6[high]"],
      });
    }
    expect(table.lists?.["with-removed"]?.models).toEqual(["openai/gpt-6"]);
    expect(table.default).toEqual({ auto: true, models: ["anthropic/claude-opus-5-5[high]", "openai/gpt-6[high]"] });
    // The entry naming an account that is only off in Arc stays as written.
    expect(table.rules?.find((rule) => rule.id === "agent-off")?.use).toEqual({ models: [`vendor-on/model-y@${OFF}`] });
  });

  it("clears the catalogue-miss flags those entries alone caused, and no other flag", async () => {
    writeRoutingTable({
      ...(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]),
      // A bare entry still names model-z: its flag stays.
      lists: { "with-removed": { models: [`vendor-off/model-x-xhigh@${REMOVED}`, "vendor-off/model-z"] } },
    });
    flagModelUnavailable({ modelKey: "vendor-off/model-x-xhigh", reason: "not_in_catalog", catalogSignature: "s" });
    flagModelUnavailable({ modelKey: "vendor-off/model-z", reason: "not_in_catalog", catalogSignature: "s" });
    flagModelUnavailable({ modelKey: "openai/gpt-6", reason: "not_in_catalog", catalogSignature: "s" });
    const cleaned = await cleanRoutingOfRemovedAccounts([REMOVED]);
    expect(cleaned?.flagsCleared).toEqual(["vendor-off/model-x-xhigh"]);
    expect(
      readUnavailableModels()
        .map((row) => row.modelKey)
        .toSorted(),
    ).toEqual(["openai/gpt-6", "vendor-off/model-z"]);
  });

  it("never clears an operator's ignore of the same model", async () => {
    writeRoutingTable({ default: { models: [`vendor-off/model-x-xhigh@${REMOVED}`, "openai/gpt-6"] } });
    setModelIgnored("vendor-off/model-x-xhigh", true);
    await cleanRoutingOfRemovedAccounts([REMOVED]);
    expect(readUnavailableModels()).toContainEqual({
      modelKey: "vendor-off/model-x-xhigh",
      reason: "operator_ignored",
    });
  });

  it("leaves a chain empty rather than filling it with anything", async () => {
    writeRoutingTable({
      rules: [{ id: "only", when: [{ provider: "agent", value: "x" }], use: { models: [`vendor-off/m@${REMOVED}`] } }],
    });
    await cleanRoutingOfRemovedAccounts([REMOVED]);
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: [] });
  });

  it("does nothing, and says so, when no entry names the account", async () => {
    writeRoutingTable({ default: { models: ["openai/gpt-6"] } });
    expect(await cleanRoutingOfRemovedAccounts([REMOVED])).toBeUndefined();
    expect(readRoutingTable().default).toEqual({ models: ["openai/gpt-6"] });
  });
});

describe("the boot pass and the removal hook", () => {
  it("boot pass skips missing accounts without a removal record (e.g. router sync blip), and strips only fallback entries for recorded removals", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    // Missing without a removal record: untouched.
    expect(await cleanRoutingOfAccountsNotInStore(new Set([OFF, "anthropic:default"]))).toBeUndefined();
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([REMOVED, OFF]));

    // With a removal record: fallback entries are cleaned, while a list whose index 0 names REMOVED keeps its primary.
    recordRemovedAccounts([REMOVED], "operator");
    const cleaned = await cleanRoutingOfAccountsNotInStore(new Set([OFF, "anthropic:default"]));
    expect(cleaned?.accounts).toEqual([REMOVED]);
    // `with-removed` had REMOVED at index 0, so its primary stays intact for compile to refuse.
    expect(readRoutingTable().lists?.["with-removed"]?.models).toEqual([
      `vendor-off/model-x-xhigh@${REMOVED}`,
      "openai/gpt-6",
    ]);
    // Rules and default chain had REMOVED as fallback (index > 0), so those fallback entries were cleaned.
    for (const id of RULE_IDS) {
      expect(readRoutingTable().rules?.find((rule) => rule.id === id)?.use).toEqual({
        models: ["anthropic/claude-opus-5-5[high]", "openai/gpt-6[high]"],
      });
    }
    // Run again: no fallback entries remain to clean.
    expect(await cleanRoutingOfAccountsNotInStore(new Set([OFF, "anthropic:default"]))).toBeUndefined();
  });

  it("cleans nothing when the store holds no accounts at all (unreadable or not set up)", async () => {
    recordRemovedAccounts([REMOVED], "operator");
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    expect(await cleanRoutingOfAccountsNotInStore(new Set())).toBeUndefined();
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([REMOVED, OFF]));
  });

  it("after a removal, leaves routing chains intact so compile sees dead entries", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    const cleaned = await cleanRoutingAfterAccountsRemoved([REMOVED, OFF], {
      readTable: readRoutingTable,
      rewriteChains: (await import("./store.js")).rewriteStoredModelChains,
      clearFlags: (await import("./store.js")).clearCatalogueMissFlags,
      profileIdsInStore: () => new Set([OFF]),
    });
    expect(cleaned).toBeUndefined();
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([REMOVED, OFF]));
  });
});

describe("cleanRoutingOfRemovedProvider (T-1209 item 4 & T-1207-provider-delete-leaves-model-rows)", () => {
  it("strips only the removed provider's bare rows, catalogue-miss flags, switches and kind order", async () => {
    expect(
      withoutEntriesForProviders(
        ["player-one-provider/claude-sonnet-5-5[high]", "anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"],
        new Set(["player-one-provider"]),
      ),
    ).toEqual(["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"]);

    writeRoutingTable({
      default: {
        models: ["player-one-provider/claude-sonnet-5-5", "anthropic/claude-opus-5-5[high]", "openai-codex/gpt-6-sol"],
      },
      rules: [
        {
          id: "coding",
          when: [{ provider: "task", value: "coding" }],
          use: { models: ["player-one-provider/claude-opus-5-5[high]", "anthropic/claude-sonnet-5-5"] },
        },
      ],
      lists: {
        fallback: { models: ["player-one-provider/claude-sonnet-5-5", "openai-codex/gpt-6-luna"] },
      },
    });
    flagModelUnavailable({
      modelKey: "player-one-provider/claude-sonnet-5-5",
      reason: "not_in_catalog",
      catalogSignature: "sig1",
    });
    flagModelUnavailable({
      modelKey: "openai-codex/gpt-6-sol",
      reason: "not_in_catalog",
      catalogSignature: "sig1",
    });
    setModelIgnored("player-one-provider/claude-opus-5-5", true);
    setModelSwitch("chat", "player-one-provider/claude-sonnet-5-5", "never");
    setModelSwitch("image-generation", "player-one-provider/gpt-image-2", "off");
    setModelSwitch("chat", "player-one-trial/player-one-ai", "always");
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");
    await writeKindOrder("image-generation", ["player-one-provider/gpt-image-2", "openai/gpt-image-2"]);

    const cleaned = await cleanRoutingOfRemovedProvider(["player-one-provider"]);
    expect(cleaned).toMatchObject({
      providers: ["player-one-provider"],
      rules: ["coding"],
      defaultChain: true,
      chains: 3,
      flagsCleared: ["player-one-provider/claude-sonnet-5-5"],
      switchesDeleted: 2,
      kindOrderDeleted: 1,
    });

    const table = readRoutingTable();
    expect(table.default).toEqual({
      models: ["anthropic/claude-opus-5-5[high]", "openai-codex/gpt-6-sol"],
    });
    expect(table.rules?.[0]?.use).toEqual({ models: ["anthropic/claude-sonnet-5-5"] });
    expect(table.lists?.fallback?.models).toEqual(["openai-codex/gpt-6-luna"]);
    expect(readUnavailableModels()).toEqual(
      expect.arrayContaining([
        { modelKey: "openai-codex/gpt-6-sol", reason: "not_in_catalog" },
        { modelKey: "player-one-provider/claude-opus-5-5", reason: "operator_ignored" },
      ]),
    );
    expect(readUnavailableModels().some((r) => r.modelKey === "player-one-provider/claude-sonnet-5-5")).toBe(false);
    expect(readModelSwitches("chat")).toEqual({
      allowed: ["player-one-trial/player-one-ai"],
      blocked: ["anthropic/claude-opus-5-5"],
      off: [],
    });
    expect(readModelSwitches("image-generation")).toEqual({ allowed: [], blocked: [], off: [] });
    expect(readKindOrder("image-generation")).toEqual(["openai/gpt-image-2"]);
  });

  it("fails closed when hasRemainingProfiles reports the provider still has an account", async () => {
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");

    const cleaned = await cleanRoutingAfterProviderRemoved(["anthropic"], {
      hasRemainingProfiles: (id) => id === "anthropic",
    });
    expect(cleaned).toBeUndefined();
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5"] });
    expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("fails closed against the live auth store when a profile for the provider is still present (M2)", async () => {
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    const authDir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-provider-live-auth-"));
    try {
      process.env.PLAYER_ONE_AGENT_DIR = authDir;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      fs.writeFileSync(
        path.join(authDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: { "anthropic:readded": { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();

      writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"] } });
      setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");

      const cleaned = await cleanRoutingAfterProviderRemoved(["anthropic"], { verifiedEmpty: true });
      expect(cleaned).toBeUndefined();
      expect(readRoutingTable().default).toEqual({
        models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"],
      });
      expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  });

  it("keeps routing rows and switches when raw 1p.json still holds models.providers.<id> (P3-2 / M11)", async () => {
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "removed-provider-config-guard-"));
    try {
      process.env.PLAYER_ONE_AGENT_DIR = tmp;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      const configPath = path.join(tmp, "1p.json");
      fs.writeFileSync(path.join(tmp, "auth-profiles.json"), JSON.stringify({ version: 1, profiles: {} }), "utf8");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          models: {
            providers: {
              anthropic: { baseUrl: "https://proxy.example.test/v1", api: "anthropic-messages", models: [] },
            },
          },
        }),
        "utf8",
      );
      process.env.PLAYER_ONE_CONFIG_PATH = configPath;
      clearRuntimeAuthProfileStoreSnapshots();

      writeRoutingTable({ default: { models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"] } });
      setModelSwitch("chat", "anthropic/claude-sonnet-5-5", "never");

      const cleaned = await cleanRoutingAfterProviderRemoved(["anthropic"], { verifiedEmpty: true });
      expect(cleaned).toBeUndefined();
      expect(readRoutingTable().default).toEqual({
        models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"],
      });
      expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-sonnet-5-5"]);
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("boot pass (cleanRoutingOfAccountsNotInStore) never sweeps bare provider/model rows or migration redirects", async () => {
    writeRoutingTable({
      default: { models: ["player-one-provider/claude-sonnet-5-5", "anthropic/claude-opus-5-5"] },
    });
    writeMigratedProfiles({ "cliproxy:a1": "anthropic:via:cliproxy:a1" });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });

    expect(await cleanRoutingOfAccountsNotInStore(new Set(["anthropic:default"]))).toBeUndefined();
    expect(readRoutingTable().default).toEqual({
      models: ["player-one-provider/claude-sonnet-5-5", "anthropic/claude-opus-5-5"],
    });
    // No boot heal: stale migration redirects stay untouched until an operator disconnect or read-time guard handles them.
    expect(lookupMigratedProfile("cliproxy:a1")).toBe("anthropic:via:cliproxy:a1");
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
    );
  });

  it("extracts unique normalized upstream providers only from virtual :via: profile ids", () => {
    expect(
      upstreamProvidersOfVirtualProfiles([
        "cliproxy:default",
        "anthropic:via:cliproxy:a1",
        "Anthropic:via:cliproxy:a2",
        "openai-codex:via:cliproxy:a8",
        "anthropic:direct",
      ]),
    ).toEqual(["anthropic", "openai-codex"]);
  });

  it("prunes migration redirects on cleanRoutingAfterAccountsRemoved even when no routing rule named @profile", async () => {
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
    writeMigratedProfiles({
      "cliproxy:a1": "anthropic:via:cliproxy:a1",
      "work-router:b1": "anthropic:via:cliproxy:b1",
    });
    writeMigratedModelRefs({
      "cliproxy/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      "work-router/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    });

    const cleaned = await cleanRoutingAfterAccountsRemoved(["cliproxy:default", "anthropic:via:cliproxy:a1"], {
      readTable: readRoutingTable,
      rewriteChains: async () => 0,
      clearFlags: () => [],
      profileIdsInStore: () => new Set(["work-router:default", "anthropic:via:cliproxy:b1"]),
    });

    expect(cleaned).toBeUndefined();
    expect(lookupMigratedProfile("cliproxy:a1")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-haiku-5-5")).toBeUndefined();
    expect(lookupMigratedProfile("work-router:b1")).toBe("anthropic:via:cliproxy:b1");
    expect(lookupMigratedModelRef("work-router/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    );
  });

  it("prunes v1 bare-target migration redirects for emptied upstreams while keeping targets still served by live providers (P2-1)", async () => {
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] } });
    writeMigratedModelRefs({
      "cliproxy/gpt-6-sol": "openai-codex/gpt-6-sol",
      "cliproxy/claude-sonnet-5-5": "anthropic/claude-sonnet-5-5",
      "work-router/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    });

    const cleaned = await cleanRoutingAfterProviderRemoved(["cliproxy"], {
      hasRemainingProfiles: (id) => id === "anthropic" || id === "work-router",
      hasConfigProvider: () => false,
    });

    expect(cleaned).toBeDefined();
    expect(lookupMigratedModelRef("cliproxy/gpt-6-sol")).toBeUndefined();
    expect(lookupMigratedModelRef("cliproxy/claude-sonnet-5-5")).toBe("anthropic/claude-sonnet-5-5");
    expect(lookupMigratedModelRef("work-router/claude-haiku-5-5")).toBe(
      "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:b1",
    );
  });

  it("preserves player-one-trial migrated_profiles redirects on trial provider removal (P3-1)", async () => {
    writeMigratedProfiles({
      "player-one-provider:plan-trial": "player-one-trial:plan-trial",
    });

    await cleanRoutingAfterProviderRemoved(["player-one-trial"], {
      preserveModelSwitches: true,
      hasRemainingProfiles: () => false,
      hasConfigProvider: () => false,
    });

    expect(lookupMigratedProfile("player-one-provider:plan-trial")).toBe("player-one-trial:plan-trial");
  });

  it("keeps redirects for a profile that reappeared in auth-profiles.json before provider cleanup ran (P3-2 / M4)", async () => {
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "removed-provider-resync-race-"));
    try {
      process.env.PLAYER_ONE_AGENT_DIR = tmp;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      const configPath = path.join(tmp, "1p.json");
      fs.writeFileSync(configPath, JSON.stringify({}), "utf8");
      process.env.PLAYER_ONE_CONFIG_PATH = configPath;
      fs.writeFileSync(
        path.join(tmp, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "anthropic:via:cliproxy:a1": { type: "api_key", provider: "anthropic", key: "re-synced-key" }, // secret-scan-ok
          },
        }),
        "utf8",
      );
      clearRuntimeAuthProfileStoreSnapshots();

      writeMigratedProfiles({
        "old-router:a1": "anthropic:via:cliproxy:a1",
        "old-router:a8": "openai-codex:via:cliproxy:a8",
      });
      writeMigratedModelRefs({
        "old-router/claude-haiku-5-5": "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
        "old-router/gpt-6-sol": "openai-codex/gpt-6-sol@openai-codex:via:cliproxy:a8",
      });

      await cleanRoutingAfterProviderRemoved(["old-router"], {
        verifiedEmpty: true,
        removedProfileIds: ["old-router:default", "anthropic:via:cliproxy:a1", "openai-codex:via:cliproxy:a8"],
      });

      // a1 is live again in the store, so its redirects survive; a8 is gone, so its redirects are pruned.
      expect(lookupMigratedProfile("old-router:a1")).toBe("anthropic:via:cliproxy:a1");
      expect(lookupMigratedModelRef("old-router/claude-haiku-5-5")).toBe(
        "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1",
      );
      expect(lookupMigratedProfile("old-router:a8")).toBeUndefined();
      expect(lookupMigratedModelRef("old-router/gpt-6-sol")).toBeUndefined();
    } finally {
      clearRuntimeAuthProfileStoreSnapshots();
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
      if (prevSingleStore === undefined) {
        delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
      } else {
        process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
      }
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

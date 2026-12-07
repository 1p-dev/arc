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
import {
  accountsNamedInRouting,
  chainEntryProfile,
  cleanRoutingAfterAccountsRemoved,
  cleanRoutingOfAccountsNotInStore,
  cleanRoutingOfRemovedAccounts,
  routingNamingAccounts,
  withoutEntriesNaming,
} from "./removed-account-entries.js";
import {
  flagModelUnavailable,
  readRoutingTable,
  readUnavailableModels,
  setModelIgnored,
  setRoutingDbPathForTests,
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
  it("cleans only the accounts the store no longer holds, so an account off in Arc keeps its entries", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    const cleaned = await cleanRoutingOfAccountsNotInStore(new Set([OFF, "anthropic:default"]));
    expect(cleaned?.accounts).toEqual([REMOVED]);
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([OFF]));
    // Run again: nothing is dead any more.
    expect(await cleanRoutingOfAccountsNotInStore(new Set([OFF, "anthropic:default"]))).toBeUndefined();
  });

  it("cleans nothing when the store holds no accounts at all (unreadable or not set up)", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    expect(await cleanRoutingOfAccountsNotInStore(new Set())).toBeUndefined();
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([REMOVED, OFF]));
  });

  it("after a removal, leaves an account the runtime's store still holds", async () => {
    writeRoutingTable(maiShapedTable() as unknown as Parameters<typeof writeRoutingTable>[0]);
    const cleaned = await cleanRoutingAfterAccountsRemoved([REMOVED, OFF], {
      readTable: readRoutingTable,
      rewriteChains: (await import("./store.js")).rewriteStoredModelChains,
      clearFlags: (await import("./store.js")).clearCatalogueMissFlags,
      profileIdsInStore: () => new Set([OFF]),
    });
    expect(cleaned?.accounts).toEqual([REMOVED]);
    expect(accountsNamedInRouting(readRoutingTable())).toEqual(new Set([OFF]));
  });
});

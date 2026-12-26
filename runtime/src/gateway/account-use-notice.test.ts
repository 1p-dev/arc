import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AccountOthersOff, AccountTurnedOff } from "../agents/auth-profiles/account-use-upgrade.js";
import type { RemovedAccountsCleanup } from "../agents/routing/removed-account-entries.js";
import { setRoutingCleanedListener } from "../agents/routing/removed-account-entries.js";
import { recordRemovedAccounts } from "../agents/routing/removed-accounts.js";
import { flushRouterCaches, resolveRoute, setRemovedFallbackNoticeListener } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import {
  type AccountUseNoticeDeps,
  type AccountUseNoticeRecord,
  announceAccountUse,
  announceRoutingCleanups,
  noteRemovedProviderRowsSweep,
  runAccountUseUpgrade,
} from "./account-use-notice.js";

// The upgrade's one bell notice (Use in Arc, T-1206): kept until it rings, rung once; and the boot pass that cleans
// routing of accounts no longer in the store, counted in the same notice.

const D1: AccountTurnedOff = {
  profileId: "vendor-off:via:cliproxy:a1",
  name: "D1 (Vendor Off)",
  provider: "Vendor Off",
  reason: "Vendor Off limits accounts used through apps other than its own.",
};

function deps(params: {
  turnedOff?: AccountTurnedOff[];
  othersOff?: AccountOthersOff[];
  unattendedBilling?: AccountOthersOff[];
  cleaned?: RemovedAccountsCleanup;
  storeIds?: string[];
}) {
  let record: AccountUseNoticeRecord = { version: 1 };
  const notify = vi.fn(async () => undefined);
  const cleanRouting = vi.fn(async () => params.cleaned);
  const cleanAgentChains = vi.fn(async () => 0);
  const cleanHarnessModels = vi.fn(async () => [] as string[]);
  const d: AccountUseNoticeDeps = {
    record: vi.fn(async () =>
      params.turnedOff === undefined
        ? undefined
        : {
            turnedOff: params.turnedOff,
            othersOff: params.othersOff ?? [],
            unattendedBilling: params.unattendedBilling ?? [],
            unattendedRecorded: 0,
            othersRecorded: 0,
            since: 1,
          },
    ),
    naming: () => ({ rules: 11, defaultChain: false }),
    profileIdsInStore: () => new Set(params.storeIds ?? ["anthropic:default"]),
    cleanRouting,
    cleanAgentChains,
    cleanHarnessModels,
    readRecord: async () => record,
    writeRecord: async (next) => {
      record = next;
    },
    notify,
  };
  return { d, notify, cleanRouting, cleanAgentChains, cleanHarnessModels, current: () => record };
}

const CLEANED: RemovedAccountsCleanup = {
  accounts: ["vendor-off:via:cliproxy:a2"],
  rules: Array.from({ length: 11 }, (_, i) => `rule-${i}`),
  defaultChain: true,
  chains: 12,
  flagsCleared: ["vendor-off/model-x", "vendor-off/model-z"],
};

describe("the account-use upgrade notice", () => {
  it("names the billing accounts whose scheduled work still runs", async () => {
    const { d, notify } = deps({
      turnedOff: [],
      unattendedBilling: [{ profileId: "nvidia:default", name: "NVIDIA", provider: "NVIDIA" }],
    });
    await runAccountUseUpgrade(d);
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledWith(
      "Scheduled and overnight work still runs on NVIDIA, which can add to your bill. Turn it off in each account's window if you don't want that.",
    );
  });

  it("names the pay-per-use accounts contacts, callers and public agents no longer use, with nothing turned off", async () => {
    const { d, notify } = deps({
      turnedOff: [],
      othersOff: [
        {
          profileId: "openai:billing",
          name: "Work key (OpenAI)",
          provider: "OpenAI",
          kinds: ["spoken-replies", "chat", "embedding"],
        },
        { profileId: "openrouter:default", name: "OpenRouter", provider: "OpenRouter", kinds: ["chat", "web-search"] },
      ],
    });
    await runAccountUseUpgrade(d);
    await announceAccountUse(d);
    // Every kind those accounts serve, once each, in the canon's order (Frank, 7 Dec 2026 08:43: side calls too).
    expect(notify).toHaveBeenCalledWith(
      "Contacts, callers and public agents can no longer use Work key (OpenAI) and OpenRouter, which can add to your bill: no chat, web search, spoken replies or memory search in their chats. Turn it back on in each account's window.",
    );
  });

  it("gives no list for a record kept from before the notice named kinds, and drops kinds it does not know", async () => {
    const { d, notify } = deps({
      turnedOff: [],
      othersOff: [
        { profileId: "openrouter:default", name: "OpenRouter", provider: "OpenRouter" },
        { profileId: "brave:default", name: "Brave Search", provider: "Brave Search", kinds: ["not-a-kind"] },
      ],
    });
    await runAccountUseUpgrade(d);
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledWith(
      "Contacts, callers and public agents can no longer use OpenRouter and Brave Search, which can add to your bill. Turn it back on in each account's window.",
    );
  });

  it("keeps what it will say, rings once, and then holds nothing", async () => {
    const { d, notify, current } = deps({ turnedOff: [D1], cleaned: CLEANED });
    await runAccountUseUpgrade(d);
    expect(current().pending).toMatchObject({ rulesNamingThem: 11, cleaned: { rules: 11, defaultChain: true } });
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
    const message = String((notify.mock.calls[0] as unknown[] | undefined)?.[0]);
    expect(message).toContain("Arc no longer uses D1 (Vendor Off), and 11 routing rules that named it skip it.");
    expect(message).toContain(
      "11 routing rules and the default order no longer name a vendor-off account, which was removed.",
    );
    expect(current()).toEqual({ version: 1 });
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("runs the routing cleanup on every boot, also when the upgrade ran before, and the agents' settings with it", async () => {
    const { d, notify, cleanRouting, cleanAgentChains, cleanHarnessModels } = deps({
      cleaned: CLEANED,
      storeIds: ["a", "b"],
    });
    await runAccountUseUpgrade(d);
    expect(cleanRouting).toHaveBeenCalledWith(new Set(["a", "b"]));
    expect(cleanAgentChains).toHaveBeenCalledWith(new Set(["a", "b"]));
    expect(cleanHarnessModels).toHaveBeenCalledWith(new Set(["a", "b"]));
    await announceAccountUse(d);
    expect(String((notify.mock.calls[0] as unknown[] | undefined)?.[0])).toBe(
      "11 routing rules and the default order no longer name a vendor-off account, which was removed.",
    );
  });

  it("says nothing when the upgrade turned nothing off and nothing was cleaned", async () => {
    const { d, notify } = deps({ turnedOff: [] });
    await runAccountUseUpgrade(d);
    await announceAccountUse(d);
    expect(notify).not.toHaveBeenCalled();
  });

  it("still cleans routing when the upgrade itself fails", async () => {
    const { d, cleanRouting } = deps({ cleaned: CLEANED });
    d.record = vi.fn(async () => {
      throw new Error("store locked");
    });
    await runAccountUseUpgrade(d);
    expect(cleanRouting).toHaveBeenCalledTimes(1);
  });

  it("notifies the operator once when compile skips a removed fallback entry in a routing rule", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-use-notice-fallback-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    flushRouterCaches();
    const { d, notify } = deps({});
    announceRoutingCleanups(d);
    try {
      const removed = "vendor-off:via:cliproxy:a2";
      recordRemovedAccounts([removed], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        rules: [
          {
            id: "coding",
            when: [{ provider: "agent", value: "x" }],
            use: { models: ["custom-ai/model-1", `vendor-off/m@${removed}`] },
          },
        ],
      });
      const cfg = {
        models: {
          providers: {
            "custom-ai": { baseUrl: "https://example.com", models: [{ id: "model-1", name: "Model 1" }] },
          },
        },
      } as never;
      resolveRoute({ cfg, context: { agentId: "x" } });
      resolveRoute({ cfg, context: { agentId: "x" } });
      await Promise.resolve();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(String((notify.mock.calls[0] as unknown[] | undefined)?.[0])).toContain('Routing rule "coding"');
      expect(String((notify.mock.calls[0] as unknown[] | undefined)?.[0])).toContain("Edit rule coding in Routing.");
    } finally {
      setRoutingCleanedListener();
      setRemovedFallbackNoticeListener();
      setRoutingDbPathForTests(null);
      flushRouterCaches();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records one bell notice for the one-time removed-provider sweep and sends nothing when nothing was removed", async () => {
    const { d, notify, current } = deps({});
    await noteRemovedProviderRowsSweep(
      {
        status: "done",
        providers: ["mistral"],
        removals: [
          { where: "default", entry: "mistral/mistral-large-fake" },
          { where: "rule:rule-mistral", entry: "mistral/mistral-large-fake" },
          { where: "rule:rule-mistral", entry: "mistral/mistral-small-fake@mistral:default" },
          { where: "list:drafts", entry: "mistral/mistral-small-fake:high" },
        ],
        flagsCleared: [],
      },
      d,
    );
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String((notify.mock.calls[0] as unknown[] | undefined)?.[0])).toBe(
      "1 routing rule, 1 routing list and the default order no longer name a Mistral account, which was removed.",
    );
    expect(current()).toEqual({ version: 1 });
    // Calling announce again sends nothing.
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);

    // Empty sweep or skipped/already_done sweep records no notice at all.
    await noteRemovedProviderRowsSweep({ status: "done", providers: ["fal"], removals: [], flagsCleared: [] }, d);
    await noteRemovedProviderRowsSweep({ status: "already_done" }, d);
    await noteRemovedProviderRowsSweep({ status: "skipped", reason: "failed" }, d);
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

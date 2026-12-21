import { describe, expect, it, vi } from "vitest";
import type { AccountOthersOff, AccountTurnedOff } from "../agents/auth-profiles/account-use-upgrade.js";
import type { RemovedAccountsCleanup } from "../agents/routing/removed-account-entries.js";
import {
  cleanRoutingAfterAccountsRemoved,
  setRoutingCleanedListener,
} from "../agents/routing/removed-account-entries.js";
import {
  type AccountUseNoticeDeps,
  type AccountUseNoticeRecord,
  announceAccountUse,
  announceRoutingCleanups,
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

  it("rings at once when the operator's removal cleans rules, not at the next boot", async () => {
    const { d, notify, current } = deps({});
    announceRoutingCleanups(d);
    try {
      const removed = "vendor-off:via:cliproxy:a2";
      const cleaned = await cleanRoutingAfterAccountsRemoved([removed], {
        readTable: () => ({
          rules: [
            { id: "coding", when: [{ provider: "agent", value: "x" }], use: { models: [`vendor-off/m@${removed}`] } },
          ],
        }),
        rewriteChains: async () => 1,
        clearFlags: () => [],
        profileIdsInStore: () => new Set(["anthropic:default"]),
      });
      expect(cleaned?.rules).toEqual(["coding"]);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(String((notify.mock.calls[0] as unknown[] | undefined)?.[0])).toBe(
        "1 routing rule no longer names a vendor-off account, which was removed.",
      );
      expect(current()).toEqual({ version: 1 });
    } finally {
      setRoutingCleanedListener();
    }
  });
});

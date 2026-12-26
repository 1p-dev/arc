// The disconnect gate and the account gate: while anything but chats depends on what goes, it is refused
// with the list and no acknowledgement lets it through; chats alone are asked about once; a check that cannot run
// refuses.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountDependentsCheck, DisconnectCheck } from "../../agents/providers/retarget/retarget.js";
import { maiShapedInstall } from "../../agents/providers/retarget/retarget.test-helpers.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import {
  accountDependentsGate,
  DISCONNECT_REFERENCES_LISTED,
  installAccounts,
  judgeEmptiedPools,
  leavesNoAccount,
  providerRemovalProfiles,
  removalLeavesEmpty,
  removalLeavesEmptyRefusal,
  disconnectGate,
  lastAccountProvider,
  viaAccountsOf,
} from "./disconnect-references.js";

afterEach(() => {
  setRoutingDbPathForTests(null);
});

function checkOf(total: number, fingerprint = "fp-1"): DisconnectCheck {
  const references = Array.from({ length: total }, (_, i) => ({
    group: "chats" as const,
    where: `chat agent:main:${i}`,
  }));
  return {
    from: "1p-provider",
    references,
    counts: { harnessAgents: 0, cronJobs: 0, chats: total, routing: 0, settings: 0 },
    total,
    unread: [],
    fingerprint,
  };
}

describe("disconnectGate", () => {
  it("goes ahead when nothing names the connection", async () => {
    const gate = await disconnectGate("kimi", undefined, {
      stores: () => ({}) as never,
      check: async () => checkOf(0),
    });
    expect(gate.go).toBe(true);
  });

  it("answers the counted list, and goes ahead only with that list's fingerprint", async () => {
    const check = vi.fn(async () => checkOf(3));
    const deps = { stores: () => ({}) as never, check };
    const asked = await disconnectGate("1p-provider", undefined, deps);
    expect(asked.go).toBe(false);
    if (asked.go) {
      return;
    }
    expect(asked.payload.error).toBe("references_left");
    expect(asked.payload.refuses).toBe(false);
    expect(asked.payload.message).toBe(
      "3 chats still name 1p-provider. On its next turn, a chat pinned to one of its accounts stops and asks you to pick another. A chat with only one of its models picked gets no answer until it is changed, or moves to the default model. If a chat moves, a different account may pay. Confirm to disconnect it.",
    );
    expect(asked.payload.check).toMatchObject({ total: 3, fingerprint: "fp-1", more: 0 });

    expect((await disconnectGate("1p-provider", "fp-old", deps)).go).toBe(false);
    expect((await disconnectGate("1p-provider", 42, deps)).go).toBe(false);
    expect((await disconnectGate("1p-provider", " fp-1 ", deps)).go).toBe(true);
  });

  it("caps the places it names, and says how many more", async () => {
    const gate = await disconnectGate("1p-provider", undefined, {
      stores: () => ({}) as never,
      check: async () => checkOf(DISCONNECT_REFERENCES_LISTED + 5),
    });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.check.references).toHaveLength(DISCONNECT_REFERENCES_LISTED);
      expect(gate.payload.check.more).toBe(5);
      expect(gate.payload.check.counts.chats).toBe(DISCONNECT_REFERENCES_LISTED + 5);
    }
  });

  it("refuses when the check itself failed: it cannot say nothing depends on it", async () => {
    const gate = await disconnectGate("1p-provider", undefined, {
      stores: () => ({}) as never,
      check: async () => {
        throw new Error("routing store locked");
      },
    });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.refuses).toBe(true);
      expect(gate.payload.message).toContain("could not be checked");
    }
  });

  it("refuses for good while anything but chats names it, whatever the acknowledgement", async () => {
    const withRule: DisconnectCheck = {
      ...checkOf(2),
      references: [...checkOf(2).references, { group: "routing", where: "routing rule coder" }],
      counts: { harnessAgents: 0, cronJobs: 0, chats: 2, routing: 1, settings: 0 },
      total: 3,
    };
    const deps = { stores: () => ({}) as never, check: async () => withRule };
    const asked = await disconnectGate("1p-provider", undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(true);
      expect(asked.payload.message).toBe(
        "2 chats and 1 routing chain or fallback still name 1p-provider, so it was not disconnected. Change each one listed to another connection, or clear it (or retarget them all onto one), first; then disconnect it.",
      );
    }
    expect((await disconnectGate("1p-provider", "fp-1", deps)).go).toBe(false);
  });

  it("refuses when a store could not be read, even with nothing found and the fingerprint", async () => {
    const unread = { ...checkOf(0), unread: ["the routing store cannot be opened"] };
    const deps = { stores: () => ({}) as never, check: async () => unread };
    const gate = await disconnectGate("1p-provider", "fp-1", deps);
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.refuses).toBe(true);
      expect(gate.payload.message).toContain("could not all be read (the routing store cannot be opened)");
    }
    const chatsAndUnread = { ...checkOf(2), unread: ["the cron store cannot be read"] };
    expect((await disconnectGate("1p-provider", "fp-1", { ...deps, check: async () => chatsAndUnread })).go).toBe(
      false,
    );
  });

  it("lists instead of refusing when no account is left on the install, but still refuses on an unread store", async () => {
    const withRule: DisconnectCheck = {
      ...checkOf(0),
      references: [{ group: "routing", where: "routing default" }],
      counts: { harnessAgents: 0, cronJobs: 0, chats: 0, routing: 1, settings: 0 },
      total: 1,
    };
    const deps = { stores: () => ({}) as never, check: async () => withRule, noAccountLeft: true };
    const asked = await disconnectGate("anthropic", undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(false);
      expect(asked.payload.message).toContain(
        "1 routing chain or fallback still names 1p-provider, and no account is left",
      );
      expect(asked.payload.message).toContain("so no account can serve it until you connect one");
    }
    expect((await disconnectGate("anthropic", "fp-1", deps)).go).toBe(true);
    const unread = { ...withRule, unread: ["the cron store cannot be read"] };
    expect((await disconnectGate("anthropic", "fp-1", { ...deps, check: async () => unread })).go).toBe(false);
  });

  it("promises no other account to chats when none is left on the install", async () => {
    const deps = {
      stores: () => ({}) as never,
      check: async () => ({ ...checkOf(2), from: "cliproxy" }),
      noAccountLeft: true,
      accountless: () => [],
    };
    const asked = await disconnectGate("cliproxy", undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(false);
      expect(asked.payload.message).toBe(
        "2 chats still name CLIProxyAPI, and no account is left after this, so no account can serve them until you connect one. Then check each one listed: until you change it, it may stop, or go on with another model. Confirm to remove CLIProxyAPI.",
      );
      expect(asked.payload.check.from).toBe("cliproxy");
    }
    expect((await disconnectGate("cliproxy", "fp-1", deps)).go).toBe(true);
  });

  it("calls the connection what the Accounts page calls it, whatever it answers", async () => {
    const named = { ...checkOf(1), from: "openai" };
    const rule = { ...named, counts: { ...named.counts, routing: 1 }, total: 2 };
    const unread = { ...named, unread: ["the cron store cannot be read"] };
    const messageOf = async (check: () => Promise<DisconnectCheck>) => {
      const asked = await disconnectGate("openai", undefined, { stores: () => ({}) as never, check });
      return asked.go ? undefined : asked.payload.message;
    };
    expect(await messageOf(async () => named)).toContain("1 chat still names OpenAI.");
    expect(await messageOf(async () => rule)).toContain(
      "1 chat and 1 routing chain or fallback still name OpenAI, so it was not disconnected.",
    );
    expect(await messageOf(async () => unread)).toContain("What still names OpenAI could not all be read");
    expect(
      await messageOf(async () => {
        throw new Error("routing store locked");
      }),
    ).toContain("What still uses OpenAI could not be checked");
  });

  it("passes a router's synced accounts to the check", async () => {
    const check = vi.fn(async () => checkOf(0));
    await disconnectGate("cliproxy", undefined, {
      stores: () => ({}) as never,
      check,
      viaAccounts: () => ["anthropic:via:cliproxy:a2"],
    });
    expect(check).toHaveBeenCalledWith({}, "cliproxy", ["anthropic:via:cliproxy:a2"]);
  });

  it("counts a mai-shaped install through the real planner", async () => {
    const install = await maiShapedInstall();
    const gate = await disconnectGate("1p-provider", undefined, { stores: () => install.stores });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.message).toMatch(/^1 harness agent, 1 cron job, 4 chats, /);
      expect(gate.payload.refuses).toBe(true);
      const again = await disconnectGate("1p-provider", gate.payload.check.fingerprint, {
        stores: () => install.stores,
      });
      expect(again.go).toBe(false);
    }
  });
});

describe("lastAccountProvider", () => {
  const store = {
    profiles: {
      "cliproxy:default": { provider: "cliproxy" },
      "anthropic:a": { provider: "anthropic" },
      "anthropic:b": { provider: "anthropic" },
      "custom:x": {},
    },
  };

  it("names the provider when the account is its last one", () => {
    expect(lastAccountProvider("cliproxy:default", store)).toBe("cliproxy");
    expect(lastAccountProvider("custom:x", store)).toBe("custom");
  });

  it("is undefined when the provider keeps another account, or the account is not stored", () => {
    expect(lastAccountProvider("anthropic:a", store)).toBeUndefined();
    expect(lastAccountProvider("env:OPENAI_API_KEY", store)).toBeUndefined();
    expect(lastAccountProvider("nope:default", store)).toBeUndefined();
  });

  it("counts a router connection's derived accounts as going with it, but not another key account (router S3)", () => {
    const derived = (from: string) => ({ provider: "cliproxy", metadata: { routerDerivedFrom: from } });
    const router = {
      profiles: {
        "cliproxy:default": { provider: "cliproxy" },
        "cliproxy:a1": derived("cliproxy:default"),
        "cliproxy:a2": derived("cliproxy:default"),
      },
    };
    expect(lastAccountProvider("cliproxy:default", router)).toBe("cliproxy");
    const withOwnKey = { profiles: { ...router.profiles, "cliproxy:hand": { provider: "cliproxy" } } };
    expect(lastAccountProvider("cliproxy:default", withOwnKey)).toBeUndefined();
  });
});

describe("viaAccountsOf", () => {
  it("names the synced accounts whose connection is one of the router's own accounts", () => {
    const store = {
      profiles: {
        "cliproxy:default": { provider: "cliproxy" },
        "cliproxy:other": { provider: "cliproxy" },
        "anthropic:via:cliproxy:a2": {
          provider: "anthropic",
          type: "api_key",
          via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "cp", ref: "a2", label: "A2" },
        },
        "anthropic:via:cliproxy:a9": {
          provider: "anthropic",
          type: "api_key",
          via: {
            adapter: "cliproxy",
            connectionProfileId: "team-router:default",
            prefix: "cp",
            ref: "a9",
            label: "A9",
          },
        },
        "anthropic:direct": { provider: "anthropic" },
      },
    };
    expect(viaAccountsOf("cliproxy", store as never)).toEqual(["anthropic:via:cliproxy:a2"]);
    expect(viaAccountsOf("anthropic", store as never)).toEqual([]);
  });
});

function accountCheckOf(counts: Partial<AccountDependentsCheck["counts"]>): AccountDependentsCheck {
  const full = {
    chats: 0,
    spawnedChats: 0,
    harnessAgents: 0,
    cronJobs: 0,
    routing: 0,
    settings: 0,
    authOrder: 0,
    pools: 0,
    emptiedPools: 0,
    ...counts,
  };
  const references: AccountDependentsCheck["references"] = [];
  for (let i = 0; i < full.chats; i += 1) {
    references.push({
      group: "chats",
      where: `chat agent:main:aa:${i} authProfileOverride`,
      sessionKey: `agent:main:aa:${i}`,
    });
  }
  for (let i = 0; i < full.spawnedChats; i += 1) {
    references.push({
      group: "spawnedChats",
      where: `chat agent:local-dev:subagent:${i} authProfileOverride`,
      sessionKey: `agent:local-dev:subagent:${i}`,
      spawnerAgentId: "local-dev",
    });
  }
  if (full.pools > 0) {
    references.push({ group: "pools", where: "account pool G1 (g1)" });
  }
  return {
    accounts: ["anthropic:work"],
    references,
    counts: full,
    total: Object.values(full).reduce((a, b) => a + b, 0),
    unread: [],
    fingerprint: "afp",
  };
}

describe("accountDependentsGate", () => {
  const stores = () => ({}) as never;

  it("goes ahead when nothing depends on the account", async () => {
    expect(
      (
        await accountDependentsGate(["anthropic:work"], undefined, {
          stores,
          noAccountLeft: () => false,
          check: async () => accountCheckOf({}),
        })
      ).go,
    ).toBe(true);
  });

  it("asks once when only chats are pinned to it, spawned ones one line per spawning agent", async () => {
    const deps = {
      stores,
      noAccountLeft: () => false,
      check: async () => accountCheckOf({ chats: 2, spawnedChats: 3 }),
    };
    const asked = await accountDependentsGate(["anthropic:work"], undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.error).toBe("account_dependents_left");
      expect(asked.payload.refuses).toBe(false);
      expect(asked.payload.check.spawnedBy).toEqual([{ agentId: "local-dev", chats: 3 }]);
      expect(asked.payload.check.references.map((ref) => ref.group)).toEqual(["chats", "chats"]);
      expect(asked.payload.message).toBe(
        "2 chats pinned to it and 3 spawned chats pinned to it. On its next turn, a chat pinned to this account stops and asks you to pick another. Confirm to remove anthropic:work.",
      );
    }
    expect((await accountDependentsGate(["anthropic:work"], "afp", deps)).go).toBe(true);
  });

  it("asks once when the only thing left is a pool it would leave empty that nothing uses", async () => {
    const deps = { stores, noAccountLeft: () => false, check: async () => accountCheckOf({ emptiedPools: 1 }) };
    const asked = await accountDependentsGate(["anthropic:work"], undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(false);
    }
    expect((await accountDependentsGate(["anthropic:work"], "afp", deps)).go).toBe(true);
  });

  it("refuses for good while anything but chats depends on it, even with the fingerprint", async () => {
    const deps = { stores, noAccountLeft: () => false, check: async () => accountCheckOf({ chats: 1, pools: 1 }) };
    const asked = await accountDependentsGate(["anthropic:work"], "afp", deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(true);
      expect(asked.payload.message).toBe(
        "anthropic:work is still used by 1 chat pinned to it and 1 account pool it would leave empty, so it was not removed. Removing it would leave them on an account that no longer exists. Change each one listed to another account, or clear it, first; then remove it.",
      );
    }
  });

  it("refuses when a store could not be read, even with only chats and the fingerprint", async () => {
    const check = { ...accountCheckOf({ chats: 1 }), unread: ["the account pools cannot be read"] };
    const gate = await accountDependentsGate(["anthropic:work"], "afp", {
      stores,
      noAccountLeft: () => false,
      check: async () => check,
    });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.refuses).toBe(true);
    }
    const none = { ...accountCheckOf({}), unread: ["the account pools cannot be read"] };
    expect(
      (
        await accountDependentsGate(["anthropic:work"], undefined, {
          stores,
          noAccountLeft: () => false,
          check: async () => none,
        })
      ).go,
    ).toBe(false);
  });

  it("lists what would refuse in the confirm when no account is left on the install", async () => {
    const deps = {
      stores,
      check: async () => accountCheckOf({ pools: 1, chats: 1 }),
      noAccountLeft: () => true,
    };
    const asked = await accountDependentsGate(["anthropic:work"], undefined, deps);
    expect(asked.go).toBe(false);
    if (!asked.go) {
      expect(asked.payload.refuses).toBe(false);
      expect(asked.payload.message).toContain(
        "no account is left after this, so no account can serve them until you connect one",
      );
      expect(asked.payload.message).toContain(
        "until you connect one. Then check each one listed: until you change it, it may stop, or go on with another model.",
      );
    }
    expect((await accountDependentsGate(["anthropic:work"], "afp", deps)).go).toBe(true);
    expect((await accountDependentsGate(["anthropic:work"], "afp", { ...deps, noAccountLeft: () => false })).go).toBe(
      false,
    );
  });

  it("says no account is left, and offers no other one, when the last account goes", async () => {
    const messageFor = async (counts: Parameters<typeof accountCheckOf>[0]) => {
      const asked = await accountDependentsGate(["anthropic:work"], undefined, {
        stores,
        accountless: () => [],
        noAccountLeft: () => true,
        check: async () => accountCheckOf(counts),
      });
      return asked.go ? undefined : asked.payload.message;
    };
    expect(await messageFor({ emptiedPools: 1 })).toBe(
      "1 account pool left empty. No account is left after this, so a chat that needs one gets no answer until you connect one. Confirm to remove anthropic:work.",
    );
    expect(await messageFor({ chats: 1, emptiedPools: 1 })).toBe(
      "1 chat pinned to it and 1 account pool left empty. No account is left after this, so a chat that needs one gets no answer until you connect one. A chat pinned to this account may then ask you to pick the new one. Confirm to remove anthropic:work.",
    );
  });

  it("names what may still answer without an account once none is left", async () => {
    const accountless = () => [{ name: "Amazon Bedrock", hostLogin: "AWS" as const }, { name: "Ollama" }];
    const listed = await accountDependentsGate(["anthropic:work"], undefined, {
      stores,
      accountless,
      noAccountLeft: () => true,
      check: async () => accountCheckOf({ pools: 1 }),
    });
    expect(listed.go).toBe(false);
    if (!listed.go) {
      expect(listed.payload.message).toContain(
        "no account is left after this. On the Default Pool, Amazon Bedrock may still answer on this computer's AWS login, which bills per use; Ollama may still answer without an account. No account can serve it until you connect one.",
      );
      expect(listed.payload.message).not.toContain("so no account can serve");
    }

    const emptied = { stores, accountless, check: async () => accountCheckOf({ emptiedPools: 1 }) };
    const last = await accountDependentsGate(["anthropic:work"], undefined, { ...emptied, noAccountLeft: () => true });
    expect(last.go).toBe(false);
    if (!last.go) {
      expect(last.payload.message).toContain(
        "On the Default Pool, Amazon Bedrock may still answer on this computer's AWS login, which bills per use; Ollama may still answer without an account.",
      );
    }
    const others = await accountDependentsGate(["anthropic:work"], undefined, {
      ...emptied,
      noAccountLeft: () => false,
    });
    expect(others.go).toBe(false);
    if (!others.go) {
      expect(others.payload.message).not.toContain("Amazon Bedrock");
    }
  });

  it("refuses when the check cannot run", async () => {
    const gate = await accountDependentsGate(["anthropic:work"], "afp", {
      stores,
      check: async () => {
        throw new Error("routing store locked");
      },
    });
    expect(gate.go).toBe(false);
    if (!gate.go) {
      expect(gate.payload.refuses).toBe(true);
    }
  });
});

describe("removalLeavesEmpty", () => {
  it("refuses a pool the judge says may not be left empty, a synced router account included", async () => {
    const judged: Array<ReadonlySet<string>> = [];
    const found = await removalLeavesEmpty(["cliproxy:default", "anthropic:via:cliproxy:a2", "cliproxy:config"], {
      emptiedPools: (going) => {
        judged.push(going);
        return {
          refusing: ["account pool G1 (used by agent coder)"],
          informing: ["account pool Spare (left empty; nothing uses it)"],
        };
      },
      readConfig: async () => ({}),
    });
    expect([...judged[0]].toSorted()).toEqual(["anthropic:via:cliproxy:a2", "cliproxy:config", "cliproxy:default"]);
    expect(found.pools).toEqual(["account pool G1 (used by agent coder)"]);
    expect(removalLeavesEmptyRefusal("cliproxy", found)?.message).toBe(
      "Removing cliproxy would leave account pool G1 (used by agent coder) with no account, so it was not removed. Add another account there, or move what uses it to another pool, first; then remove it.",
    );
  });

  it("leaves a pool only the confirm names to the pools confirm", async () => {
    const found = await removalLeavesEmpty(["x:a"], {
      emptiedPools: () => ({ refusing: [], informing: ["account pool Spare (left empty; nothing uses it)"] }),
      readConfig: async () => ({}),
    });
    expect(removalLeavesEmptyRefusal("x", found)).toBeUndefined();
  });

  it("names an account order a synced router account would leave empty while its provider keeps others", async () => {
    const found = await removalLeavesEmpty(["cliproxy:default", "anthropic:via:cliproxy:a2"], {
      emptiedPools: () => ({ refusing: [], informing: [] }),
      readConfig: async () => ({ auth: { order: { anthropic: ["anthropic:via:cliproxy:a2"] } } }),
      keepsOtherAccounts: (provider) => provider === "anthropic",
    });
    expect(found.authOrder).toEqual(["1p.json auth.order[anthropic]"]);
  });

  it("refuses when the pools cannot be read", async () => {
    const unread = await removalLeavesEmpty(["x:a"], {
      emptiedPools: () => {
        throw new Error("locked");
      },
      readConfig: async () => ({}),
    });
    expect(removalLeavesEmptyRefusal("x", unread)?.message).toContain("could not be read");
  });
});

describe("judgeEmptiedPools", () => {
  const base = {
    agentPools: () => ({}),
    projects: () => [],
    apiKeysByPool: () => new Map<string, number>(),
  };

  it("lets an unused named pool go to the confirm, and refuses one something is bound to, naming it", () => {
    const pools = () => [
      { id: "spare", name: "Spare", isDefault: false, accountOrder: ["x:a"] },
      { id: "g1", name: "G1", isDefault: false, accountOrder: ["x:a"] },
      { id: "g2", name: "G2", isDefault: false, accountOrder: ["x:a"] },
      { id: "g3", name: "G3", isDefault: false, accountOrder: ["x:a"] },
      { id: "kept", name: "Kept", isDefault: false, accountOrder: ["x:a", "y:b"] },
    ];
    const judged = judgeEmptiedPools(new Set(["x:a"]), {
      pools,
      storedAccounts: () => ["x:a", "y:b"],
      agentPools: () => ({ coder: "g1" }),
      projects: () => [{ id: "p1", name: "Site", allowedPools: ["g2"] }],
      apiKeysByPool: () => new Map([["g3", 2]]),
    });
    expect(judged.informing).toEqual(["account pool Spare (left empty; no agent, project or key uses it)"]);
    expect(judged.refusing).toEqual([
      "account pool G1 (used by agent coder)",
      "account pool G2 (used by project Site)",
      "account pool G3 (used by 2 API key(s))",
    ]);
  });

  it("refuses leaving the Default Pool empty while another account remains on the install", () => {
    const judged = judgeEmptiedPools(new Set(["x:a"]), {
      ...base,
      pools: () => [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: ["x:a"] }],
      storedAccounts: () => ["x:a", "y:b"],
    });
    expect(judged.refusing).toEqual(["account pool Default Pool (every chat not bound to another pool runs on it)"]);
  });

  it("lets the only account go, own or plan, with the confirm saying no account is left", () => {
    for (const only of ["anthropic:me", "player-one-trial:plan-1"]) {
      const judged = judgeEmptiedPools(new Set([only]), {
        ...base,
        pools: () => [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: [only] }],
        storedAccounts: () => [only],
      });
      expect(judged).toEqual({
        refusing: [],
        informing: ["account pool Default Pool (no account is left in it until you connect one)"],
        informingPoolIds: ["default"],
      });
    }
  });

  it("names a provider that may still answer on the Default Pool, and asks about the ones that stay", () => {
    const asked: string[][] = [];
    const judged = judgeEmptiedPools(new Set(["anthropic:me"]), {
      ...base,
      pools: () => [{ id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:me"] }],
      storedAccounts: () => ["anthropic:me"],
      accountless: (leaving) => {
        asked.push([...leaving]);
        return [{ name: "Amazon Bedrock", hostLogin: "AWS" }];
      },
    });
    expect(asked).toEqual([["anthropic"]]);
    expect(judged.informing).toEqual([
      "account pool Default Pool (no account is left; Amazon Bedrock may still answer on this computer's AWS login, which bills per use)",
    ]);
  });

  it("lets a router delete that takes every account on the install go to the confirm", () => {
    const going = new Set(["cliproxy:default", "anthropic:via:cliproxy:a2", "cliproxy:config"]);
    const judged = judgeEmptiedPools(going, {
      ...base,
      pools: () => [
        { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:via:cliproxy:a2"] },
      ],
      storedAccounts: () => ["cliproxy:default", "anthropic:via:cliproxy:a2"],
    });
    expect(judged.refusing).toEqual([]);
    expect(judged.informing).toHaveLength(1);
  });
});

describe("providerRemovalProfiles", () => {
  it("takes the connection's own accounts, its synced accounts and its config row", () => {
    const store = {
      profiles: {
        "cliproxy:default": { provider: "cliproxy" },
        "anthropic:via:cliproxy:a2": {
          provider: "anthropic",
          type: "api_key",
          via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "cp", ref: "a2", label: "A2" },
        },
        "anthropic:direct": { provider: "anthropic" },
      },
    };
    expect(providerRemovalProfiles("cliproxy", store as never).toSorted()).toEqual(
      ["anthropic:via:cliproxy:a2", "cliproxy:config", "cliproxy:default"].toSorted(),
    );
  });
});

describe("leavesNoAccount", () => {
  const managedGroq = { provider: "groq", type: "api_key", metadata: { vaultManaged: "managed-infrastructure-groq" } };

  it("leaves a platform-owned infrastructure key out, but counts a Player One AI plan account", () => {
    expect(
      leavesNoAccount(["anthropic:mine"], { profiles: { "anthropic:mine": {}, "groq:managed": managedGroq } } as never),
    ).toBe(true);
    expect(
      leavesNoAccount(["anthropic:mine"], {
        profiles: { "anthropic:mine": {}, "player-one-trial:plan-1": {} },
      } as never),
    ).toBe(false);
    expect(installAccounts({ profiles: { "anthropic:mine": {}, "groq:managed": managedGroq } } as never)).toEqual([
      "anthropic:mine",
    ]);
  });

  it("never reads an unreadable store as no account left", () => {
    expect(
      leavesNoAccount(["a:1"], {
        get profiles(): never {
          throw new Error("store locked");
        },
      } as never),
    ).toBe(false);
  });

  it("is true only when every stored account goes", () => {
    const store = { profiles: { "a:1": {}, "b:2": {} } };
    expect(leavesNoAccount(["a:1", "b:2", "b:config"], store)).toBe(true);
    expect(leavesNoAccount(["a:1"], store)).toBe(false);
  });
});

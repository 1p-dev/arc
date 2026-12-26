// What depends on accounts about to be removed: the retarget passes in account mode count only what names
// the account itself, one test per kind, and a provider-wide reference never counts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { writeMigratedModelRefs, writeMigratedProfiles } from "../../routing/migration-redirects.js";
import {
  retargetRoutingReferences,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../../routing/store.js";
import {
  accountDependentsCountsLine,
  checkAccountDependents,
  checkDisconnect,
  type RetargetCronJob,
  type RetargetHarnessAgent,
  type RetargetStores,
} from "./retarget.js";

const X = "anthropic:work";
const VIA = "anthropic:via:cliproxy:a2";

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-dependents-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function storesWith(parts: {
  config?: Record<string, unknown>;
  sessions?: Record<string, SessionEntry>;
  accounts?: string[];
  harnessAgents?: RetargetHarnessAgent[];
  cron?: RetargetCronJob[];
}): RetargetStores {
  return {
    targetAccounts: () => [],
    hasConnection: () => true,
    targetModels: async () => undefined,
    routing: (rewrite, opts) => retargetRoutingReferences(rewrite, opts),
    readConfig: async () => structuredClone(parts.config ?? {}),
    writeConfig: async () => {
      throw new Error("the check never writes");
    },
    storedAccounts: () => new Set(parts.accounts ?? []),
    sessions: function* () {
      for (const [sessionKey, entry] of Object.entries(parts.sessions ?? {})) {
        yield { storePath: "/store/main", sessionKey, entry: structuredClone(entry) };
      }
    },
    writeSession: async () => {
      throw new Error("the check never writes");
    },
    harnessAgents: () => parts.harnessAgents ?? [],
    cronJobs: async () => parts.cron ?? [],
  };
}

function entry(fields: Partial<SessionEntry>): SessionEntry {
  return { sessionId: "s", updatedAt: 1, ...fields } as SessionEntry;
}

describe("checkAccountDependents", () => {
  it("counts nothing for an account nothing names, and a provider-wide model never counts", async () => {
    writeRoutingTable({ default: { models: ["anthropic/claude-opus-5-5"] }, rules: [], lists: {} } as never);
    const check = await checkAccountDependents(
      storesWith({
        config: { agents: { defaults: { model: { primary: "anthropic/claude-opus-5-5" } } } },
        sessions: { "agent:main:aa:1": entry({ providerOverride: "anthropic", modelOverride: "claude-opus-5-5" }) },
        harnessAgents: [{ agentId: "coder", model: "anthropic/claude-opus-5-5", models: [] }],
      }),
      [X],
    );
    expect(check.total).toBe(0);
  });

  it("counts a chat its owner pinned to the account", async () => {
    const check = await checkAccountDependents(
      storesWith({
        sessions: {
          "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }),
          // Stored before the source was recorded, never moved by a compaction: the owner's, as placement reads it.
          "agent:main:aa:2": entry({ authProfileOverride: X }),
        },
      }),
      [X],
    );
    expect(check.counts.chats).toBe(2);
    expect(check.references.every((ref) => ref.sessionKey)).toBe(true);
  });

  it("counts a chat pinned to an account that moved under the account it moved to", async () => {
    const [before, after] = ["player-one-provider:plan-free-trial", "player-one-trial:plan-free-trial"];
    writeMigratedProfiles({ [before]: after });
    const pinned = entry({
      providerOverride: "player-one-provider",
      modelOverride: "player-one-ai",
      authProfileOverride: before,
      authProfileOverrideSource: "user",
    });
    const stores = storesWith({ sessions: { "agent:main:aa:1": pinned }, accounts: [after] });
    expect((await checkAccountDependents(stores, [before])).total).toBe(0);
    expect((await checkDisconnect(stores, "player-one-provider")).total).toBe(0);
    expect((await checkAccountDependents(stores, [after])).counts.chats).toBe(1);
    expect((await checkDisconnect(stores, "player-one-trial")).counts.chats).toBe(1);
    // The check reads a copy: the stored chat is as it was.
    expect(pinned).toMatchObject({ providerOverride: "player-one-provider", authProfileOverride: before });
  });

  it("reads the trial's model under its own provider once the chat's account has moved", async () => {
    const moved = "player-one-trial:plan-free-trial";
    const stores = storesWith({
      sessions: {
        "agent:main:aa:1": entry({
          providerOverride: "player-one-provider",
          modelOverride: "player-one-ai",
          authProfileOverride: moved,
          authProfileOverrideSource: "user",
        }),
      },
      accounts: [moved],
    });
    expect((await checkDisconnect(stores, "player-one-provider")).total).toBe(0);
    expect((await checkDisconnect(stores, "player-one-trial")).counts.chats).toBe(1);
  });

  it("counts a chat under the account it names while that account is stored, whatever redirect is left", async () => {
    writeMigratedProfiles({ [X]: "anthropic:other" });
    writeMigratedModelRefs({ [`anthropic/claude-opus-5-5@${X}`]: "anthropic/claude-opus-5-5@anthropic:other" });
    const stores = storesWith({
      sessions: {
        "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }),
        "agent:main:aa:2": entry({ providerOverride: "anthropic", modelOverride: `claude-opus-5-5@${X}` }),
      },
      accounts: [X, "anthropic:other"],
    });
    expect((await checkAccountDependents(stores, [X])).counts.chats).toBe(2);
    expect((await checkAccountDependents(stores, ["anthropic:other"])).total).toBe(0);
  });

  it("follows no move when no stored account can be read", async () => {
    writeMigratedProfiles({ [X]: "anthropic:other" });
    const stores = storesWith({
      sessions: { "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }) },
      accounts: [],
    });
    expect((await checkAccountDependents(stores, [X])).counts.chats).toBe(1);
  });

  it("leaves out the placer's own pick, which is placed again on the next turn", async () => {
    const check = await checkAccountDependents(
      storesWith({
        sessions: {
          "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "auto" }),
          "agent:main:aa:2": entry({ authProfileOverride: X, authProfileOverrideCompactionCount: 1 }),
        },
      }),
      [X],
    );
    expect(check.total).toBe(0);
  });

  it("counts a chat whose model is pinned with @account, once even when its account pin names it too", async () => {
    const check = await checkAccountDependents(
      storesWith({
        sessions: {
          "agent:main:aa:1": entry({
            providerOverride: "anthropic",
            modelOverride: `claude-opus-5-5@${X}`,
            authProfileOverride: X,
            authProfileOverrideSource: "user",
          }),
        },
      }),
      [X],
    );
    expect(check.counts.chats).toBe(1);
    expect(check.references).toHaveLength(2);
  });

  it("groups spawned chats by spawning agent and leaves out ended ones", async () => {
    const check = await checkAccountDependents(
      storesWith({
        sessions: {
          "agent:local-dev:subagent:1": entry({
            authProfileOverride: X,
            authProfileOverrideSource: "user",
            spawnedBy: "agent:local-dev:main",
            status: "running",
          }),
          "agent:local-dev:subagent:2": entry({
            authProfileOverride: X,
            authProfileOverrideSource: "user",
            spawnedBy: "agent:local-dev:main",
            status: "done",
          }),
        },
      }),
      [X],
    );
    expect(check.counts.spawnedChats).toBe(1);
    expect(check.counts.chats).toBe(0);
    expect(check.references[0]).toMatchObject({ group: "spawnedChats", spawnerAgentId: "local-dev" });
  });

  it("counts routing entries pinned to the account: a rule, a list and the default", async () => {
    writeRoutingTable({
      lists: { pinned: { label: "Pinned", models: [`anthropic/claude-haiku-5-5@${X}`] } },
      rules: [
        {
          id: "coder",
          enabled: true,
          when: [{ provider: "agent", value: "coder" }],
          use: { models: [`anthropic/claude-opus-5-5@${X}[high]`, "openai/gpt-6"] },
        },
      ],
      default: { models: ["anthropic/claude-opus-5-5", `anthropic/claude-sonnet-5-5@${X}`] },
    } as never);
    const check = await checkAccountDependents(storesWith({}), [X]);
    expect(check.counts.routing).toBe(3);
  });

  it("counts a harness list naming the account, but not an account taken out of it", async () => {
    writeHarnessPoolValue("claude", { accounts: [{ profileId: X }] });
    writeHarnessPoolValue("codex", { accounts: [], out: [X] });
    const check = await checkAccountDependents(storesWith({}), [X]);
    expect(check.counts.routing).toBe(1);
  });

  it("counts an agent's model setting pinned to the account", async () => {
    const check = await checkAccountDependents(
      storesWith({
        config: {
          agents: {
            list: [{ id: "coder", model: { primary: `anthropic/claude-opus-5-5@${X}`, fallbacks: ["openai/gpt-6"] } }],
          },
        },
      }),
      [X],
    );
    expect(check.counts.settings).toBe(1);
  });

  it("counts a harness agent and a cron job whose model names the account", async () => {
    const check = await checkAccountDependents(
      storesWith({
        harnessAgents: [{ agentId: "coder", model: `anthropic/claude-opus-5-5@${X}`, models: [] }],
        cron: [{ id: "nightly", model: `anthropic/claude-haiku-5-5@${X}` }],
      }),
      [X],
    );
    expect(check.counts.harnessAgents).toBe(1);
    expect(check.counts.cronJobs).toBe(1);
  });

  it("counts an account order it would leave empty, not one that keeps another account", async () => {
    const check = await checkAccountDependents(
      storesWith({
        config: { auth: { order: { anthropic: [X], openai: ["openai:a", X] } } },
      }),
      [X],
    );
    expect(check.counts.authOrder).toBe(1);
    expect(check.references.find((ref) => ref.group === "authOrder")?.where).toContain("auth.order[anthropic]");
  });

  it("leaves an emptied account order alone when its provider keeps no other account", async () => {
    const check = await checkAccountDependents(storesWith({ config: { auth: { order: { anthropic: [X] } } } }), [X], {
      keepsOtherAccounts: () => false,
    });
    expect(check.counts.authOrder).toBe(0);
  });

  it("names a cron store it cannot read as unread, never as no cron jobs", async () => {
    const stores = storesWith({});
    stores.cronJobs = async () => {
      throw new Error("cron store locked");
    };
    const check = await checkAccountDependents(stores, [X]);
    expect(check.unread).toContain("the cron store cannot be read");
  });

  it("counts a pool it would leave with no account", async () => {
    const check = await checkAccountDependents(storesWith({}), [X], {
      pools: () => [
        { id: "g1", name: "G1", accountOrder: [X] },
        { id: "default", name: "Default Pool", accountOrder: [X, "openai:a"] },
      ],
    });
    expect(check.counts.pools).toBe(1);
    expect(accountDependentsCountsLine(check)).toBe("1 account pool it would leave empty");
  });

  it("takes judged pools in place of plain ones: refusing ones block, informing ones only inform", async () => {
    const check = await checkAccountDependents(storesWith({}), [X], {
      pools: () => [{ id: "g1", name: "G1", accountOrder: [X] }],
      emptiedPools: (going) => {
        expect([...going]).toEqual([X]);
        return {
          refusing: ["account pool G1 (used by agent coder)"],
          informing: ["account pool Spare (left empty; nothing uses it)"],
        };
      },
    });
    expect(check.counts.pools).toBe(1);
    expect(check.counts.emptiedPools).toBe(1);
  });

  it("lists chats placed on a pool it would leave empty, as it lists pinned chats", async () => {
    const check = await checkAccountDependents(
      storesWith({
        sessions: {
          "agent:main:aa:1": entry({ poolId: "spare" }),
          "agent:local-dev:subagent:1": entry({
            poolId: "spare",
            spawnedBy: "agent:local-dev:main",
            status: "running",
          }),
          "agent:local-dev:subagent:2": entry({ poolId: "spare", spawnedBy: "agent:local-dev:main", status: "done" }),
          "agent:main:aa:2": entry({ poolId: "other" }),
        },
      }),
      [X],
      {
        emptiedPools: () => ({
          refusing: [],
          informing: ["account pool Spare (left empty; no agent, project or key uses it)"],
          informingPoolIds: ["spare"],
        }),
      },
    );
    expect(check.counts.chats).toBe(1);
    expect(check.counts.spawnedChats).toBe(1);
    expect(check.references.find((ref) => ref.sessionKey === "agent:main:aa:1")?.where).toBe(
      "chat agent:main:aa:1 poolId",
    );
  });

  it("binds its fingerprint to the list", async () => {
    const stores = storesWith({
      sessions: { "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }) },
    });
    const first = await checkAccountDependents(stores, [X]);
    expect((await checkAccountDependents(stores, [X])).fingerprint).toBe(first.fingerprint);
    const more = storesWith({
      sessions: {
        "agent:main:aa:1": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }),
        "agent:main:aa:2": entry({ authProfileOverride: X, authProfileOverrideSource: "user" }),
      },
    });
    expect((await checkAccountDependents(more, [X])).fingerprint).not.toBe(first.fingerprint);
  });
});

describe("checkDisconnect with a router's synced accounts", () => {
  it("counts the chats and routing entries pinned to the router's accounts stored under another provider", async () => {
    writeRoutingTable({ default: { models: [`anthropic/claude-opus-5-5@${VIA}`] }, rules: [], lists: {} } as never);
    const stores = storesWith({
      sessions: {
        "agent:main:aa:1": entry({ authProfileOverride: VIA, authProfileOverrideSource: "user" }),
        "agent:main:aa:2": entry({ providerOverride: "anthropic", modelOverride: `claude-opus-5-5@${VIA}` }),
      },
    });
    const without = await checkDisconnect(stores, "cliproxy");
    expect(without.total).toBe(0);
    const check = await checkDisconnect(stores, "cliproxy", [VIA]);
    expect(check.counts.chats).toBe(2);
    expect(check.counts.routing).toBe(1);
  });

  it("counts a harness chat that runs through the router, before and after its account moved", async () => {
    writeMigratedProfiles({ "cliproxy:a2": VIA });
    const stores = storesWith({
      sessions: {
        "agent:main:aa:1": entry({ harnessAccounts: { cliproxy: { profileId: "cliproxy:a2", at: 1 } } }),
        "agent:main:aa:2": entry({ harnessAccounts: { anthropic: { profileId: VIA, at: 1 } } }),
        "agent:main:aa:3": entry({ harnessAccounts: { anthropic: { profileId: X, at: 1 } } }),
      },
      accounts: ["cliproxy:default", VIA, X],
    });
    const check = await checkDisconnect(stores, "cliproxy", [VIA]);
    expect(check.references.map((ref) => ref.where)).toEqual([
      "chat agent:main:aa:1 harnessAccounts[cliproxy]",
      "chat agent:main:aa:2 harnessAccounts[anthropic]",
    ]);
  });

  it("counts a model pinned with an account and a thinking level", async () => {
    const stores = storesWith({
      sessions: {
        "agent:main:aa:1": entry({ providerOverride: "anthropic", modelOverride: `claude-opus-5-5@${VIA}[high]` }),
      },
      accounts: [VIA],
    });
    expect((await checkDisconnect(stores, "cliproxy", [VIA])).counts.chats).toBe(1);
    expect((await checkAccountDependents(stores, [VIA])).counts.chats).toBe(1);
  });
});

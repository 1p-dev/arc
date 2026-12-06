import { describe, expect, it, vi } from "vitest";

// The upgrade to the account-use switches (Use in Arc, T-1206, section 05): once per store, accounts whose provider's
// default is off are recorded off by the upgrade, the rest keep unattended work, and the notice names them.

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-off"
        ? { arcUseDefault: "off", arcUseWarning: "Its terms limit other apps.", unattended: false }
        : provider === "vendor-quiet"
          ? { unattended: false }
          : actual.curatedProviderAccount(provider),
  };
});

const { recordAccountUsesInStore, countRulesNamingAccounts, accountUseUpgradeNotice, chainEntryProfile } =
  await import("./account-use-upgrade.js");
const { accountUsableInArc, accountUse } = await import("./account-use.js");
import type { AuthProfileStore } from "./types.js";

const NOW = Date.parse("2026-12-06T19:00:00.000Z");

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "vendor-off:via:cliproxy:a2": {
        type: "api_key",
        provider: "vendor-off",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "auth-a2",
          label: "CLIProxyAPI",
        },
        accountKind: "subscription",
        metadata: { displayName: "D1" },
      } as AuthProfileStore["profiles"][string],
      "vendor-off:node-1": { type: "machine", provider: "vendor-off", nodeId: "node-1", status: "signed-in", statusAt: 1 },
      "vendor-quiet:plan": { type: "oauth", provider: "vendor-quiet", expires: 0 },
      "vendor-set:key": { type: "api_key", provider: "vendor-off", key: "test-key" }, // secret-scan-ok
    },
    // The operator already turned this one on: the upgrade keeps their word.
    arcUse: { "vendor-set:key": { allowed: true, by: "operator", at: "2026-12-06T18:00:00.000Z" } },
  };
}

describe("recordAccountUsesInStore", () => {
  it("records off by the upgrade where the provider says off, and keeps the operator's own word", () => {
    const held = store();
    const recorded = recordAccountUsesInStore(held, NOW);
    expect(recorded?.turnedOff.map((account) => account.profileId)).toEqual(["vendor-off:via:cliproxy:a2"]);
    expect(recorded?.turnedOff[0]?.reason).toBe("Its terms limit other apps.");
    expect(held.arcUse?.["vendor-off:via:cliproxy:a2"]).toEqual({
      allowed: false,
      by: "upgrade",
      at: "2026-12-06T19:00:00.000Z",
    });
    expect(held.arcUse?.["vendor-set:key"]?.by).toBe("operator");
    expect(accountUsableInArc(held, "vendor-set:key")).toBe(true);
    // A sign-in held on a computer has no switch and is left alone.
    expect(held.arcUse?.["vendor-off:node-1"]).toBeUndefined();
    expect(held.accountUseSince).toBe(NOW);
  });

  it("keeps unattended work on for the rest, so nothing running today stops", () => {
    const held = store();
    recordAccountUsesInStore(held, NOW);
    expect(held.unattendedUse?.["vendor-quiet:plan"]).toMatchObject({ allowed: true, by: "upgrade" });
    expect(accountUse(held, "vendor-quiet:plan", "unattended")?.allowed).toBe(true);
    // The account now off in Arc gets no unattended record: it is not used at all.
    expect(held.unattendedUse?.["vendor-off:via:cliproxy:a2"]).toBeUndefined();
  });

  it("runs once", () => {
    const held = store();
    recordAccountUsesInStore(held, NOW);
    held.arcUse = {};
    expect(recordAccountUsesInStore(held, NOW + 1)).toBeUndefined();
    expect(held.arcUse).toEqual({});
  });
});

describe("the notice", () => {
  it("counts the rules that name an account by @profile, a list's rules once each", () => {
    const named = "vendor-off/model-x@vendor-off:via:cliproxy:a2[high]";
    expect(chainEntryProfile(named)).toBe("vendor-off:via:cliproxy:a2");
    const table = {
      lists: { coding: { models: ["other/model", named] } },
      rules: [
        { id: "a", when: [], use: { list: "coding" } },
        { id: "b", when: [], use: { models: [named] } },
        { id: "c", when: [], use: { models: ["other/model"] } },
      ],
      default: { list: "coding" },
    };
    expect(countRulesNamingAccounts(table, new Set(["vendor-off:via:cliproxy:a2"]))).toBe(3);
    expect(countRulesNamingAccounts(table, new Set(["nobody"]))).toBe(0);
  });

  it("names the accounts, the reason and the rules, with no ids", () => {
    const message = accountUseUpgradeNotice({
      turnedOff: [{ profileId: "vendor-off:via:cliproxy:a2", name: "D1", reason: "Its terms limit other apps." }],
      rulesNamingThem: 11,
      cleaned: { rules: 2, names: ["D2"] },
    });
    expect(message).toBe(
      "D1 is now off in Arc: Arc no longer uses it, even when picked, and 11 routing rules that named it skip it. Its terms limit other apps. Accounts used only by a harness on your computers aren't affected. Turn one back on in Admin → Accounts, in its account window. 2 routing rules no longer name D2, which was removed.",
    );
    expect(message).not.toContain("cliproxy:a2");
    expect(accountUseUpgradeNotice({ turnedOff: [], rulesNamingThem: 0 })).toBeUndefined();
  });
});

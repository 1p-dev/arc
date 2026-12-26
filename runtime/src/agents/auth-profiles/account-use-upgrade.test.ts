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

const { recordAccountUsesInStore, accountUseUpgradeNotice, providersOfRemovedAccounts } =
  await import("./account-use-upgrade.js");
const { accountUse } = await import("./account-use.js");
const { accountUsableInArc } = await import("./account-use-refusal.js");
const { storedProfileCanBill } = await import("./routability.js");
const { registerMachineSignInProvider, unregisterMachineSignInProvider } =
  await import("../../canon/machine-sign-in.js");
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
      "vendor-off:node-1": {
        type: "machine",
        provider: "vendor-off",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      },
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

  it("records unattended work on only where the provider's default is off, so nothing running today stops", () => {
    const held = store();
    const recorded = recordAccountUsesInStore(held, NOW);
    // Every vendor here says `unattended: false`: each account keeps the work it does today, the pay-per-use key too.
    expect(held.unattendedUse?.["vendor-quiet:plan"]).toMatchObject({ allowed: true, by: "upgrade" });
    expect(accountUse(held, "vendor-quiet:plan", "unattended")?.allowed).toBe(true);
    expect(held.unattendedUse?.["vendor-set:key"]).toMatchObject({ allowed: true, by: "upgrade" });
    // The account now off in Arc keeps it too: turned back on, the work it did still runs.
    expect(held.unattendedUse?.["vendor-off:via:cliproxy:a2"]).toMatchObject({ allowed: true, by: "upgrade" });
    // A sign-in held on a computer carries none.
    expect(held.unattendedUse?.["vendor-off:node-1"]).toBeUndefined();
    expect(recorded?.unattendedRecorded).toBe(3);
  });

  it("writes nothing where the default is on: no upgrade-written yes an audit could read as consent", () => {
    const before = store();
    const held = store();
    const recorded = recordAccountUsesInStore(held, NOW);
    // No vendor here defaults others' use off: no on is written. An account the billing facts say can add to a bill
    // (these unknown vendors fail closed as able to) is recorded off, a restriction; any other is left unset.
    expect(recorded?.othersRecorded).toBe(0);
    for (const profileId of ["vendor-off:via:cliproxy:a2", "vendor-quiet:plan"]) {
      expect(held.othersUse?.[profileId]?.allowed ?? "unset").toBe(
        storedProfileCanBill(before, profileId) ? false : "unset",
      );
      if (!storedProfileCanBill(before, profileId)) {
        expect(accountUse(held, profileId, "others")).toEqual(accountUse(before, profileId, "others"));
        expect(accountUse(held, profileId, "others")?.allowed).toBe(true);
      }
    }
  });

  it("says a provider that signs in on computers keeps those, asking the provider, not the stored sign-in", () => {
    expect(recordAccountUsesInStore(store(), NOW)?.turnedOff[0]?.machineSignIns).toBeUndefined();
    registerMachineSignInProvider("vendor-off");
    try {
      expect(recordAccountUsesInStore(store(), NOW)?.turnedOff[0]?.machineSignIns).toBe(true);
    } finally {
      unregisterMachineSignInProvider("vendor-off");
    }
  });

  it("keeps today's places as they are", () => {
    const held = { ...store(), accountPlace: { "vendor-quiet:plan": "not_routable" as const } };
    recordAccountUsesInStore(held as AuthProfileStore, NOW);
    expect(held.accountPlace).toEqual({ "vendor-quiet:plan": "not_routable" });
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
  it("names the accounts, the vendor's reason and the rules, with no ids", () => {
    const message = accountUseUpgradeNotice({
      turnedOff: [
        {
          profileId: "vendor-off:via:cliproxy:a2",
          name: "D1 (Vendor Off)",
          provider: "Vendor Off",
          reason: "Vendor Off limits accounts used through apps other than its own.",
          machineSignIns: true,
        },
      ],
      rulesNamingThem: 11,
    });
    expect(message).toBe(
      "Vendor Off accounts are now off in Arc by default: Vendor Off limits accounts used through apps other than its own. Arc no longer uses D1 (Vendor Off), and 11 routing rules that named it skip it. Using Vendor Off's own app on your computers isn't affected. Turn an account back on in Admin → Accounts & Pools, in its account window.",
    );
    expect(message).not.toContain("cliproxy:a2");
    expect(accountUseUpgradeNotice({ turnedOff: [], rulesNamingThem: 0 })).toBeUndefined();
  });

  it("says using their own apps on computers is not affected, for two such providers", () => {
    const message = accountUseUpgradeNotice({
      turnedOff: [
        { profileId: "vendor-a:one", name: "Vendor A", provider: "Vendor A", machineSignIns: true },
        { profileId: "vendor-b:one", name: "Vendor B", provider: "Vendor B", machineSignIns: true },
      ],
      rulesNamingThem: 0,
    });
    expect(message).toContain(" Using their own apps on your computers isn't affected. ");
  });

  it("counts the rules and the default order cleaned of a removed account", () => {
    expect(
      accountUseUpgradeNotice({
        turnedOff: [],
        rulesNamingThem: 0,
        cleaned: {
          rules: 11,
          defaultChain: true,
          providers: providersOfRemovedAccounts(["vendor-off:via:cliproxy:a2"]),
        },
      }),
    ).toBe("11 routing rules and the default order no longer name a vendor-off account, which was removed.");
    expect(
      accountUseUpgradeNotice({ turnedOff: [], rulesNamingThem: 0, cleaned: { rules: 1, providers: ["Vendor Off"] } }),
    ).toBe("1 routing rule no longer names a Vendor Off account, which was removed.");
  });
});

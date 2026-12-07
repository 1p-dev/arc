import { describe, expect, it } from "vitest";
import { accountUseRefusal } from "./account-use-refusal.js";
import { recordAccountUsesInStore } from "./account-use-upgrade.js";
import { accountUse } from "./account-use.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";

// The upgrade's "Unattended work: on" record is what keeps an existing account whose provider's catalogue rules
// unattended work out (Kimi, `account.unattended: false`, from the shipped catalogue) serving the scheduled jobs and
// flows it serves today (Use in Arc, T-1206, plan section 05). Step 7 (`not_for_unattended`) reads that record, so it
// must never merge or roll before this upgrade (06's merge order).

const NOW = Date.parse("2026-12-06T19:00:00.000Z");

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "kimi:default": { type: "api_key", provider: "kimi", key: "test-key" }, // secret-scan-ok
    },
  };
}

describe("an existing Kimi account after the upgrade", () => {
  it("reads off for unattended work from the catalogue alone, before the upgrade", () => {
    const held = store();
    expect(accountUse(held, "kimi:default", "unattended")).toMatchObject({ allowed: false, default: "off" });
  });

  it("keeps unattended work on, recorded by the upgrade; others' use stays unset for a plan's key", () => {
    const held = store();
    recordAccountUsesInStore(held, NOW);
    expect(held.unattendedUse?.["kimi:default"]).toEqual({
      allowed: true,
      by: "upgrade",
      at: new Date(NOW).toISOString(),
    });
    // Kimi's key is a plan's, which cannot add to a bill: its others' use is left unset and reads allowed, as before.
    expect(held.othersUse?.["kimi:default"]).toBeUndefined();
    expect(accountUse(held, "kimi:default", "others")?.allowed).toBe(true);
    expect(accountUse(held, "kimi:default", "unattended")?.allowed).toBe(true);
  });

  it("still serves an unattended turn: the one decider refuses nothing, and the account stays in the order", () => {
    const held = store();
    recordAccountUsesInStore(held, NOW);
    const unattended = { unattended: true } as const;
    expect(accountUseRefusal(held, "kimi:default", unattended)).toBeUndefined();
    expect(resolveAuthProfileOrder({ store: held, provider: "kimi", turnContext: unattended })).toContain(
      "kimi:default",
    );
  });

  it("a new Kimi account, added after the upgrade, keeps the catalogue's off", () => {
    const held = store();
    recordAccountUsesInStore(held, NOW);
    held.profiles["kimi:second"] = { type: "api_key", provider: "kimi", key: "test-key-2" }; // secret-scan-ok
    expect(recordAccountUsesInStore(held, NOW + 1)).toBeUndefined();
    expect(accountUse(held, "kimi:second", "unattended")?.allowed).toBe(false);
  });
});

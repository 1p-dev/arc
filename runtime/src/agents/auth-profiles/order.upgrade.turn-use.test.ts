/**
 * An existing account on a provider with unattended work off by default (`account.unattended: false`) keeps serving
 * unattended turns once the upgrade has recorded its "Unattended work" as on (`by: "upgrade"`, Use in Arc step 8,
 * plan 05): nothing running today stops. Without the record, the catalogue's default (off) keeps it from such a turn.
 * The record is built here, so this does not depend on the upgrade's own code.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-bg-off" ? { unattended: false } : actual.curatedProviderAccount(provider),
  };
});

const { resolveAuthProfileOrder } = await import("./order.js");
const { accountUseRefusal } = await import("./account-use-refusal.js");
type AuthProfileStore = import("./types.js").AuthProfileStore;

const UPGRADE_ON = { allowed: true, by: "upgrade", at: "2026-12-06T21:00:00.000Z" };

function store(withUpgradeRecord: boolean): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "vendor-bg-off:plan": {
        type: "api_key",
        provider: "vendor-bg-off",
        key: "fixture-plan-key", // secret-scan-ok: inert fixture
      },
    },
    ...(withUpgradeRecord ? { unattendedUse: { "vendor-bg-off:plan": UPGRADE_ON } } : {}),
  };
}

describe("an existing account the upgrade recorded on, on a provider with unattended work off by default", () => {
  it("still serves an unattended turn", () => {
    expect(accountUseRefusal(store(true), "vendor-bg-off:plan", { unattended: true })).toBeUndefined();
    expect(
      resolveAuthProfileOrder({ store: store(true), provider: "vendor-bg-off", turnContext: { unattended: true } }),
    ).toEqual(["vendor-bg-off:plan"]);
  });

  it("without the upgrade's record, the provider's default keeps it from an unattended turn only", () => {
    expect(accountUseRefusal(store(false), "vendor-bg-off:plan", { unattended: true })).toBe("not_for_unattended");
    expect(
      resolveAuthProfileOrder({ store: store(false), provider: "vendor-bg-off", turnContext: { unattended: true } }),
    ).toEqual([]);
    expect(
      resolveAuthProfileOrder({ store: store(false), provider: "vendor-bg-off", turnContext: { unattended: false } }),
    ).toEqual(["vendor-bg-off:plan"]);
  });
});

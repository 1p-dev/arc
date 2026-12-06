import { describe, expect, it, vi } from "vitest";

// The catalogue's account block for a stand-in vendor whose terms limit other apps (the bundled data is step 3's).
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-off"
        ? {
            arcUseDefault: "off",
            arcUseWarning: "Its terms limit other apps.",
            arcUseWarningLinks: { label: "Terms", urls: ["https://example.com/terms"] },
            termsCheckedAt: "2026-12",
            unattended: false,
            othersUseDefault: "off",
          }
        : provider === "vendor-warn"
          ? { arcUseWarning: "Its consumer terms limit other apps.", arcUseWarningAppliesTo: "subscription" }
          : actual.curatedProviderAccount(provider),
    curatedProviderBillingFacts: (provider: string) =>
      provider === "vendor-warn"
        ? { billing: { perToken: true, plan: true }, account: { plan: "oauth" } }
        : actual.curatedProviderBillingFacts(provider),
  };
});

const { accountUseOnNeedsConfirm } = await import("../../canon/account-use.js");
const { accountUse, setAccountUse, writeAccountUse } = await import("./account-use.js");
const { accountUsableInArc, accountUseRefusal } = await import("./account-use-refusal.js");
const { coerceAccountUse } = await import("./store.js");
const { reconcileAuthProfileStoreReferences } = await import("./integrity.js");
import type { AuthProfileStore } from "./types.js";

const AT = "2026-12-06T17:00:00.000Z";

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
      } as AuthProfileStore["profiles"][string],
      "vendor-off:plan": { type: "oauth", provider: "vendor-off", expires: 0 },
      "vendor-off:node-1": {
        type: "machine",
        provider: "vendor-off",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      },
      "someone:key": { type: "api_key", provider: "someone" },
    },
  };
}

describe("an account's use switches, as the store holds them", () => {
  it("a vendor's off default turns its accounts off in Arc, router copies included, with its warning", () => {
    const held = store();
    for (const id of ["vendor-off:via:cliproxy:a2", "vendor-off:plan"]) {
      expect(accountUse(held, id, "arc")).toEqual({
        allowed: false,
        default: "off",
        warning: "Its terms limit other apps.",
        warningLinks: { label: "Terms", urls: ["https://example.com/terms"] },
        checkedAt: "2026-12",
      });
      expect(accountUsableInArc(held, id)).toBe(false);
      expect(accountUseRefusal(held, id)).toBe("not_used_in_arc");
    }
    expect(accountUse(held, "vendor-off:plan", "unattended")?.default).toBe("off");
    expect(accountUse(held, "vendor-off:plan", "others")?.default).toBe("off");
  });

  it("a sign-in held on a computer has no Use in Arc switch", () => {
    const held = store();
    expect(accountUse(held, "vendor-off:node-1", "arc")).toBeUndefined();
    expect(accountUsableInArc(held, "vendor-off:node-1")).toBe(true);
    expect(setAccountUse(held, "vendor-off:node-1", "arc", { allowed: true, by: "operator", at: AT })).toEqual({
      ok: false,
      error: "no_switch",
    });
  });

  it("other accounts are on, and a setting wins", () => {
    const held = store();
    expect(accountUse(held, "someone:key", "arc")).toEqual({ allowed: true, default: "on" });
    expect(accountUseRefusal(held, "someone:key")).toBeUndefined();
    expect(setAccountUse(held, "vendor-off:plan", "arc", { allowed: true, by: "operator", at: AT }).ok).toBe(true);
    expect(held.arcUse?.["vendor-off:plan"]).toEqual({ allowed: true, by: "operator", at: AT });
    expect(accountUsableInArc(held, "vendor-off:plan")).toBe(true);
    expect(setAccountUse(held, "someone:key", "arc", { allowed: false, by: "operator", at: AT }).ok).toBe(true);
    expect(accountUseRefusal(held, "someone:key")).toBe("not_used_in_arc");
  });

  it("an unknown account is refused, and the locked write records who and when", async () => {
    const held = store();
    const update = vi.fn(async ({ updater }: { updater: (s: AuthProfileStore) => boolean }) =>
      updater(held) ? held : null,
    );
    const ok = await writeAccountUse(
      { profileId: "someone:key", kind: "others", allowed: false, by: "operator", now: Date.parse(AT) },
      { update: update as never },
    );
    expect(ok).toEqual({ ok: true, setting: { allowed: false, by: "operator", at: AT } });
    expect(held.othersUse?.["someone:key"]?.allowed).toBe(false);
    const missing = await writeAccountUse(
      { profileId: "nobody", kind: "arc", allowed: false, by: "operator" },
      { update: update as never },
    );
    expect(missing).toEqual({ ok: false, error: "unknown_account" });
  });

  it("a malformed stored setting reads as unset", () => {
    expect(
      coerceAccountUse({ a: { allowed: "no", by: "operator", at: AT }, b: { allowed: false, by: "upgrade", at: AT } }),
    ).toEqual({ b: { allowed: false, by: "upgrade", at: AT } });
    expect(coerceAccountUse([])).toBeUndefined();
  });

  it("an account removed takes every switch set on it with it", () => {
    const held = store();
    const set = { allowed: false, by: "operator", at: AT };
    held.arcUse = { gone: set, "someone:key": set };
    held.unattendedUse = { gone: set };
    held.othersUse = { gone: set };
    reconcileAuthProfileStoreReferences(held);
    expect(held.arcUse).toEqual({ "someone:key": set });
    expect(held.unattendedUse).toBeUndefined();
    expect(held.othersUse).toBeUndefined();
  });

  it("a warning scoped to subscriptions reaches sign-ins and router copies, never an API key, and asks nothing", () => {
    const held: AuthProfileStore = {
      version: 1,
      profiles: {
        "vendor-warn:plan": { type: "oauth", provider: "vendor-warn", expires: 0 },
        "vendor-warn:key": { type: "api_key", provider: "vendor-warn", key: "test-key" }, // secret-scan-ok
        "vendor-warn:via:cliproxy:a3": {
          type: "api_key",
          provider: "vendor-warn",
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a3",
            ref: "auth-a3",
            label: "CLIProxyAPI",
          },
          accountKind: "api",
        } as AuthProfileStore["profiles"][string],
      },
    };
    const plan = accountUse(held, "vendor-warn:plan", "arc");
    expect(plan).toEqual({ allowed: true, default: "on", warning: "Its consumer terms limit other apps." });
    expect(accountUseOnNeedsConfirm(plan!)).toBe(false);
    expect(accountUse(held, "vendor-warn:via:cliproxy:a3", "arc")?.warning).toBe(
      "Its consumer terms limit other apps.",
    );
    expect(accountUse(held, "vendor-warn:key", "arc")).toEqual({ allowed: true, default: "on" });
  });
});

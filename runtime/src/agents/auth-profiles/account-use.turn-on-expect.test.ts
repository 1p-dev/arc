import { describe, expect, it, vi } from "vitest";

// A yes that comes long after the ask writes only if the switch is still as the card showed it (T-1207, turn-on
// cards don't block, `plans/turn-on-cards-dont-block/02-shape.md`; Plan Owner ruling 2, 7 Dec 2026 15:46): the switch's
// state is frozen at ask time, whether a row was stored included, and compared inside the store's locked update, so a
// change between the read and the write cannot slip through.

const terms = vi.hoisted(() => ({ checkedAt: "2026-12", warning: "Its terms limit other apps." }));
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-off"
        ? {
            arcUseDefault: "off",
            arcUseWarning: terms.warning,
            termsCheckedAt: terms.checkedAt,
            unattended: false,
            othersUseDefault: "off",
          }
        : actual.curatedProviderAccount(provider),
  };
});

const { accountUse, writeAccountUse } = await import("./account-use.js");
import type { AccountUseSetting } from "../../canon/account-use.js";
import type { AuthProfileStore } from "./types.js";

const ASKED_AT = "2026-12-07T15:00:00.000Z";
const EARLIER = "2026-12-01T09:00:00.000Z";
const LATER = Date.parse("2026-12-07T15:20:00.000Z");
const TERMS = { warning: "Its terms limit other apps.", checkedAt: "2026-12" } as const;
/** As the card showed it: off by the provider's default, with no row stored. */
const DEFAULT_OFF = { allowed: false, row: null, ...TERMS } as const;

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "vendor-off:plan": { type: "oauth", provider: "vendor-off", expires: 0 },
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router-client-key" }, // secret-scan-ok
      "someone:key": { type: "api_key", provider: "someone" },
    },
  };
}

function updateOn(held: AuthProfileStore) {
  return vi.fn(async ({ updater }: { updater: (s: AuthProfileStore) => boolean }) => (updater(held) ? held : null));
}

const YES = { profileId: "vendor-off:plan", kind: "arc" as const, allowed: true, by: "s: approved", now: LATER };

describe("turning a switch on as the card asked it", () => {
  it("writes when the switch is still off by default, with no row, as the card showed it", async () => {
    const held = store();
    const written = await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: updateOn(held) as never });
    expect(written).toMatchObject({ ok: true });
    expect(held.arcUse?.["vendor-off:plan"]?.allowed).toBe(true);
  });

  it("writes when a saved off row is unchanged since the ask", async () => {
    const row: AccountUseSetting = { allowed: false, by: "operator", at: EARLIER };
    const held = store();
    held.arcUse = { "vendor-off:plan": { ...row } };
    const written = await writeAccountUse(
      { ...YES, asAsked: { allowed: false, row, ...TERMS } },
      { update: updateOn(held) as never },
    );
    expect(written).toMatchObject({ ok: true });
    expect(held.arcUse["vendor-off:plan"]?.allowed).toBe(true);
  });

  it("writes nothing and says so when it was turned on meanwhile", async () => {
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: true, by: "operator", at: ASKED_AT } };
    const written = await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: updateOn(held) as never });
    expect(written).toEqual({ ok: false, error: "changed", what: "already_on" });
    expect(held.arcUse["vendor-off:plan"]).toEqual({ allowed: true, by: "operator", at: ASKED_AT });
  });

  it("writes nothing when a row appeared since the ask, even one saying off", async () => {
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: false, by: "operator", at: ASKED_AT } };
    const written = await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: updateOn(held) as never });
    expect(written).toEqual({ ok: false, error: "changed", what: "switch" });
    expect(held.arcUse["vendor-off:plan"]?.allowed).toBe(false);
  });

  it("writes nothing when the saved row's time or setter moved since the ask", async () => {
    const row: AccountUseSetting = { allowed: false, by: "operator", at: EARLIER };
    for (const now of [
      { ...row, at: ASKED_AT },
      { ...row, by: "agent:main:main: turned off by an agent" },
    ]) {
      const held = store();
      held.arcUse = { "vendor-off:plan": now };
      const written = await writeAccountUse(
        { ...YES, asAsked: { allowed: false, row, ...TERMS } },
        { update: updateOn(held) as never },
      );
      expect(written).toEqual({ ok: false, error: "changed", what: "switch" });
      expect(held.arcUse["vendor-off:plan"]).toEqual(now);
    }
  });

  it("writes nothing when the row the card saw was removed since", async () => {
    const row: AccountUseSetting = { allowed: false, by: "operator", at: EARLIER };
    const held = store();
    const written = await writeAccountUse(
      { ...YES, asAsked: { allowed: false, row, ...TERMS } },
      { update: updateOn(held) as never },
    );
    expect(written).toEqual({ ok: false, error: "changed", what: "switch" });
    expect(held.arcUse).toBeUndefined();
  });

  it("writes nothing when the provider's warning or its date moved since the ask", async () => {
    for (const change of [{ checkedAt: "2027-01" }, { warning: "Its terms now forbid other apps." }]) {
      const before = { ...terms };
      Object.assign(terms, change);
      try {
        const held = store();
        const written = await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: updateOn(held) as never });
        expect(written).toEqual({ ok: false, error: "changed", what: "terms" });
        expect(held.arcUse).toBeUndefined();
      } finally {
        Object.assign(terms, before);
      }
    }
  });

  it("writes nothing when the account went away, or no longer carries the switch", async () => {
    const gone: AuthProfileStore = { version: 1, profiles: {} };
    expect(await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: updateOn(gone) as never })).toEqual({
      ok: false,
      error: "unknown_account",
    });

    // A router connection carries no use switch (the card was raised on an account that became one: a router copy now
    // names it).
    const held = store();
    held.profiles["cliproxy:claude-a"] = {
      type: "api_key",
      provider: "anthropic",
      key: "test-router-client-key", // secret-scan-ok: inert fixture
      accountKind: "subscription",
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a",
        ref: "a",
        label: "CLIProxyAPI",
      },
    } as never;
    expect(
      await writeAccountUse(
        { ...YES, profileId: "cliproxy:default", asAsked: DEFAULT_OFF },
        { update: updateOn(held) as never },
      ),
    ).toMatchObject({ ok: false, error: "no_switch" });
    expect(held.arcUse).toBeUndefined();
  });

  it.each(["unattended", "others"] as const)("holds for the %s switch too", async (kind) => {
    const key = kind === "unattended" ? "unattendedUse" : "othersUse";
    // As asked: off by default, with whatever warning the card quoted, read as the tool reads it.
    const held = store();
    const shown = accountUse(held, "vendor-off:plan", kind)!;
    expect(shown.allowed).toBe(false);
    const asAsked = {
      allowed: false,
      row: null,
      ...(shown.warning ? { warning: shown.warning } : {}),
      ...(shown.checkedAt ? { checkedAt: shown.checkedAt } : {}),
    };
    expect(await writeAccountUse({ ...YES, kind, asAsked }, { update: updateOn(held) as never })).toMatchObject({
      ok: true,
    });
    expect(held[key]?.["vendor-off:plan"]?.allowed).toBe(true);

    // Others recorded off on upgrade for a pay-per-use account (D-1206 00:14): that row, unchanged, accepts the yes;
    // the same row turned on meanwhile is reported, not written over.
    const upgraded: AccountUseSetting = { allowed: false, by: "upgrade", at: EARLIER };
    const payPerUse = store();
    payPerUse[key] = { "someone:key": { ...upgraded } };
    expect(
      await writeAccountUse(
        { ...YES, kind, profileId: "someone:key", asAsked: { allowed: false, row: upgraded } },
        { update: updateOn(payPerUse) as never },
      ),
    ).toMatchObject({ ok: true });
    const onMeanwhile = store();
    onMeanwhile[key] = { "someone:key": { allowed: true, by: "operator", at: ASKED_AT } };
    expect(
      await writeAccountUse(
        { ...YES, kind, profileId: "someone:key", asAsked: { allowed: false, row: upgraded } },
        { update: updateOn(onMeanwhile) as never },
      ),
    ).toEqual({ ok: false, error: "changed", what: "already_on" });
  });

  it("checks inside the locked update, against the store the lock hands it", async () => {
    // The caller's earlier read said off; the locked store says on. Only the locked one counts.
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: true, by: "operator", at: ASKED_AT } };
    const update = updateOn(held);
    const written = await writeAccountUse({ ...YES, asAsked: DEFAULT_OFF }, { update: update as never });
    expect(update).toHaveBeenCalledTimes(1);
    expect(written).toMatchObject({ ok: false, error: "changed" });
  });
});

import { describe, expect, it, vi } from "vitest";

// A yes that comes long after the ask writes only if the switch is still as the card showed it (T-1207, turn-on
// cards don't block, `plans/turn-on-cards-dont-block/02-shape.md`): checked inside the store's locked update, so a
// change between the read and the write cannot slip through.

const terms = vi.hoisted(() => ({ checkedAt: "2026-12", warning: "Its terms limit other apps." }));
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) =>
      provider === "vendor-off"
        ? { arcUseDefault: "off", arcUseWarning: terms.warning, termsCheckedAt: terms.checkedAt }
        : actual.curatedProviderAccount(provider),
  };
});

const { writeAccountUse } = await import("./account-use.js");
import type { AuthProfileStore } from "./types.js";

const ASKED_AT = "2026-12-07T15:00:00.000Z";
const LATER = Date.parse("2026-12-07T15:20:00.000Z");
const AS_ASKED = { allowed: false, warning: "Its terms limit other apps.", checkedAt: "2026-12" } as const;

function store(): AuthProfileStore {
  return { version: 1, profiles: { "vendor-off:plan": { type: "oauth", provider: "vendor-off", expires: 0 } } };
}

function updateOn(held: AuthProfileStore) {
  return vi.fn(async ({ updater }: { updater: (s: AuthProfileStore) => boolean }) => (updater(held) ? held : null));
}

const YES = { profileId: "vendor-off:plan", kind: "arc" as const, allowed: true, by: "s: approved", now: LATER };

describe("turning a switch on as the card asked it", () => {
  it("writes when the switch is still as the card showed it", async () => {
    const held = store();
    const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: updateOn(held) as never });
    expect(written).toMatchObject({ ok: true });
    expect(held.arcUse?.["vendor-off:plan"]?.allowed).toBe(true);
  });

  it("writes nothing and says so when it was turned on meanwhile", async () => {
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: true, by: "operator", at: ASKED_AT } };
    const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: updateOn(held) as never });
    expect(written).toEqual({ ok: false, error: "changed", what: "already_on" });
    expect(held.arcUse["vendor-off:plan"]).toEqual({ allowed: true, by: "operator", at: ASKED_AT });
  });

  it("writes nothing when somebody set the switch again since the ask, even back to off", async () => {
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: false, by: "operator", at: ASKED_AT } };
    const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: updateOn(held) as never });
    expect(written).toEqual({ ok: false, error: "changed", what: "switch" });
    expect(held.arcUse["vendor-off:plan"]?.allowed).toBe(false);
  });

  it("writes nothing when the provider's warning or its date moved since the ask", async () => {
    for (const change of [{ checkedAt: "2027-01" }, { warning: "Its terms now forbid other apps." }]) {
      const before = { ...terms };
      Object.assign(terms, change);
      try {
        const held = store();
        const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: updateOn(held) as never });
        expect(written).toEqual({ ok: false, error: "changed", what: "terms" });
        expect(held.arcUse).toBeUndefined();
      } finally {
        Object.assign(terms, before);
      }
    }
  });

  it("writes nothing when the account went away", async () => {
    const held: AuthProfileStore = { version: 1, profiles: {} };
    const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: updateOn(held) as never });
    expect(written).toEqual({ ok: false, error: "unknown_account" });
  });

  it("checks inside the locked update, against the store the lock hands it", async () => {
    // The caller's own earlier read said off; the locked store says on. Only the locked one counts.
    const held = store();
    held.arcUse = { "vendor-off:plan": { allowed: true, by: "operator", at: ASKED_AT } };
    const update = updateOn(held);
    const written = await writeAccountUse({ ...YES, asAsked: AS_ASKED }, { update: update as never });
    expect(update).toHaveBeenCalledTimes(1);
    expect(written).toMatchObject({ ok: false, error: "changed" });
  });
});

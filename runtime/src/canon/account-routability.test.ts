import { describe, expect, it } from "vitest";
import {
  ACCOUNT_PLACES,
  type AccountPlace,
  CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE,
  describeNotRoutableReason,
  EXISTING_KEYS_TAKE_NEW_DEFAULT,
  placementAtUpgrade,
  placementForNewAccount,
  placementsForNewAccount,
  placeOfUnstoredKind,
  placeWithOperatorYes,
  type RoutableKind,
  resolveAccountRoutability,
} from "./account-routability.js";

describe("the routable-account rule (canon): the stored place is the whole answer", () => {
  it("is routable with no stored place, and when placed routable", () => {
    expect(resolveAccountRoutability({ kind: "chat" })).toEqual({ routable: true });
    expect(resolveAccountRoutability({ kind: "chat", place: "routable" })).toEqual({ routable: true });
  });

  it("is not routable when placed there, with the reason", () => {
    expect(resolveAccountRoutability({ kind: "chat", place: "not_routable" })).toEqual({
      routable: false,
      reason: "placed_not_routable",
    });
    expect(describeNotRoutableReason("placed_not_routable").length).toBeGreaterThan(10);
  });

  it("knows two places", () => {
    const places: readonly AccountPlace[] = ACCOUNT_PLACES;
    expect(places).toEqual(["routable", "not_routable"]);
  });
});

describe("the rule takes the kind: one account, two kinds, two places", () => {
  it("answers each kind from the place stored for it", () => {
    expect(resolveAccountRoutability({ kind: "chat", place: "not_routable" }).routable).toBe(false);
    expect(resolveAccountRoutability({ kind: "spoken-replies", place: "routable" }).routable).toBe(true);
    expect(resolveAccountRoutability({ kind: "spoken-replies" }).routable).toBe(true);
  });
});

describe("where an account goes when it is added, for each kind (decided once)", () => {
  const key = { accountKind: "api" as const, servesKind: true };

  it("puts an API key in routable for a kind no plan covers", () => {
    expect(placementForNewAccount({ ...key, kind: "spoken-replies", planCoversKind: false })).toBe("routable");
  });

  it("puts an API key in not routable for a kind a subscription or included account covers", () => {
    expect(placementForNewAccount({ ...key, kind: "chat", planCoversKind: true })).toBe("not_routable");
  });

  it("puts a subscription, an included account and an account with no kind in routable", () => {
    for (const accountKind of ["subscription", "included", undefined] as const) {
      expect(placementForNewAccount({ kind: "chat", accountKind, servesKind: true, planCoversKind: true })).toBe(
        "routable",
      );
    }
  });

  it("puts a key for a provider that does not serve the kind in routable", () => {
    expect(placementForNewAccount({ accountKind: "api", kind: "chat", servesKind: false, planCoversKind: true })).toBe(
      "routable",
    );
  });
});

describe("the placements of a new account, one for each kind it serves", () => {
  const key = {
    accountKind: "api" as const,
    servedKinds: ["chat", "spoken-replies", "image-description"] as RoutableKind[],
    planCoveredKinds: new Set<RoutableKind>(["chat", "image-description"]),
  };

  it("takes the default for each kind: off where a plan covers it, on where none does", () => {
    const placements = placementsForNewAccount({ ...key, holdBillingUses: false });
    expect(placements.map((p) => [p.kind, p.place, p.held])).toEqual([
      ["chat", "not_routable", false],
      ["spoken-replies", "routable", false],
      ["image-description", "not_routable", false],
    ]);
  });

  it("holds a use that can bill off until the last step confirms it, and says what the default proposed", () => {
    const placements = placementsForNewAccount({ ...key, holdBillingUses: true });
    const speech = placements.find((p) => p.kind === "spoken-replies");
    expect(speech).toMatchObject({ proposed: "routable", place: "not_routable", held: true, phrase: "pay_per_use" });
    expect(placements.find((p) => p.kind === "chat")).toMatchObject({ proposed: "not_routable", held: false });
  });

  it("never holds a subscription's, an included account's or a free provider's uses", () => {
    for (const accountKind of ["subscription", "included"] as const) {
      const placements = placementsForNewAccount({
        accountKind,
        servedKinds: ["chat"],
        planCoveredKinds: new Set(),
        holdBillingUses: true,
      });
      expect(placements[0]).toMatchObject({ place: "routable", held: false });
    }
    const free = placementsForNewAccount({
      accountKind: "api",
      keyless: true,
      servedKinds: ["chat"],
      planCoveredKinds: new Set(),
      holdBillingUses: true,
    });
    expect(free[0]).toMatchObject({ place: "routable", held: false, phrase: "free" });

    // Configurable router/custom accounts with explicit Flat rate or Free billing behave identically to direct plans.
    const flatRate = placementsForNewAccount({
      accountKind: "subscription",
      ownerBilling: "flat_rate",
      servedKinds: ["chat", "image-description", "pdf-reading"],
      planCoveredKinds: new Set<RoutableKind>(["chat", "image-description", "pdf-reading"]),
      holdBillingUses: true,
    });
    expect(flatRate.map((p) => [p.kind, p.place, p.held, p.phrase])).toEqual([
      ["chat", "routable", false, "in_your_plan"],
      ["image-description", "routable", false, "in_your_plan"],
      ["pdf-reading", "routable", false, "in_your_plan"],
    ]);

    const ownerFree = placementsForNewAccount({
      accountKind: "api",
      ownerBilling: "free",
      servedKinds: ["chat", "image-description", "pdf-reading"],
      planCoveredKinds: new Set<RoutableKind>(["chat", "image-description", "pdf-reading"]),
      holdBillingUses: true,
    });
    expect(ownerFree.map((p) => [p.kind, p.place, p.held, p.phrase])).toEqual([
      ["chat", "routable", false, "free"],
      ["image-description", "routable", false, "free"],
      ["pdf-reading", "routable", false, "free"],
    ]);

    // Pay-per-use owner billing stays held off until the operator confirms it.
    const ownerPayPerUse = placementsForNewAccount({
      accountKind: "api",
      ownerBilling: "pay_per_use",
      servedKinds: ["chat", "image-description"],
      planCoveredKinds: new Set(),
      holdBillingUses: true,
    });
    expect(ownerPayPerUse.map((p) => [p.kind, p.place, p.held, p.phrase])).toEqual([
      ["chat", "not_routable", true, "pay_per_use"],
      ["image-description", "not_routable", true, "pay_per_use"],
    ]);
  });

  it("never keeps a keyless endpoint out, even where a plan covers the kind: it bills nothing", () => {
    const placements = placementsForNewAccount({
      accountKind: "api",
      keyless: true,
      servedKinds: ["chat", "image-generation"],
      planCoveredKinds: new Set<RoutableKind>(["chat", "image-generation"]),
      holdBillingUses: false,
    });
    expect(placements.map((p) => p.place)).toEqual(["routable", "routable"]);
  });
});

describe("the phase 1 upgrade places the keys already connected once, by the same rule (Frank's answers)", () => {
  const base = { accountKind: "api" as const, servesChat: true, otherPlanAccountServesChat: true };

  it("answers 2: the keys take the rule, so a key beside a subscription goes in not routable", () => {
    expect(EXISTING_KEYS_TAKE_NEW_DEFAULT).toBe(true);
    expect(placementAtUpgrade({ ...base, providerNamedInWrittenChain: false })).toBe("not_routable");
    expect(placementAtUpgrade({ ...base, otherPlanAccountServesChat: false, providerNamedInWrittenChain: false })).toBe(
      "routable",
    );
  });

  it("answers 3: a key whose provider an operator-written chain names stays routable", () => {
    expect(CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE).toBe(true);
    expect(placementAtUpgrade({ ...base, providerNamedInWrittenChain: true })).toBe("routable");
  });
});

// The coordinator's item 5 under Frank's rule (2026-11-16).
describe("an account's place for a kind it has no stored place for", () => {
  it("is held when its places were stored and it can bill, and routable otherwise, as before", () => {
    expect(placeOfUnstoredKind({ hasStoredPlaces: true, canBill: true })).toBe("not_routable");
    expect(placeOfUnstoredKind({ hasStoredPlaces: true, canBill: false })).toBeUndefined();
    expect(placeOfUnstoredKind({ hasStoredPlaces: false, canBill: true })).toBeUndefined();
  });
});

// Frank, 2026-11-16 (the production sweep's answer 2): once an instance keeps the operator's yes, a use that bills is
// automatic only with one recorded.
describe("a use that bills, once the operator's yes is kept", () => {
  const facts = { yesKept: true, yes: undefined, canBill: () => true };
  const billingYes = { phrase: "pay_per_use" as const };
  const planYes = { phrase: "in_your_plan" as const };

  it("waits for the operator's OK with no recorded yes, placed or never placed", () => {
    expect(placeWithOperatorYes({ ...facts, place: "routable" })).toBe("not_routable");
    expect(placeWithOperatorYes({ ...facts, place: undefined })).toBe("not_routable");
  });

  it("keeps its place with a yes given while it could bill, when it cannot bill, and before the yes is kept", () => {
    expect(placeWithOperatorYes({ ...facts, place: "routable", yes: billingYes })).toBe("routable");
    expect(placeWithOperatorYes({ ...facts, place: undefined, canBill: () => false })).toBeUndefined();
    expect(placeWithOperatorYes({ ...facts, place: "routable", yesKept: false })).toBe("routable");
  });

  it("asks again when how the use bills changed: a yes given while it could not bill does not cover a use that bills", () => {
    expect(placeWithOperatorYes({ ...facts, place: undefined, yes: planYes })).toBe("not_routable");
    expect(placeWithOperatorYes({ ...facts, place: undefined, yes: planYes, canBill: () => false })).toBeUndefined();
  });

  it("never turns a use placed out on, and asks whether it bills only when that decides", () => {
    let asked = 0;
    const canBill = () => {
      asked += 1;
      return true;
    };
    expect(placeWithOperatorYes({ ...facts, place: "not_routable", yes: billingYes, canBill })).toBe("not_routable");
    expect(placeWithOperatorYes({ ...facts, place: "routable", yes: billingYes, canBill })).toBe("routable");
    expect(asked).toBe(0);
  });
});

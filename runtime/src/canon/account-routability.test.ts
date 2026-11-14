import { describe, expect, it } from "vitest";
import {
  ACCOUNT_PLACES,
  type AccountPlace,
  CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE,
  describeNotRoutableReason,
  EXISTING_KEYS_TAKE_NEW_DEFAULT,
  placementAtUpgrade,
  placementForNewAccount,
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

describe("where an account goes when it is added (decided once)", () => {
  const key = { accountKind: "api" as const, servesChat: true };

  it("puts an API key in routable when no other account serves chat on a plan", () => {
    expect(placementForNewAccount({ ...key, otherPlanAccountServesChat: false })).toBe("routable");
  });

  it("puts an API key in not routable when a subscription or included account serves chat", () => {
    expect(placementForNewAccount({ ...key, otherPlanAccountServesChat: true })).toBe("not_routable");
  });

  it("puts a subscription, an included account and an account with no kind in routable", () => {
    for (const accountKind of ["subscription", "included", undefined] as const) {
      expect(placementForNewAccount({ accountKind, servesChat: true, otherPlanAccountServesChat: true })).toBe(
        "routable",
      );
    }
  });

  it("puts a key for a provider that serves no chat in routable", () => {
    expect(placementForNewAccount({ accountKind: "api", servesChat: false, otherPlanAccountServesChat: true })).toBe(
      "routable",
    );
  });
});

describe("the upgrade places the keys already connected once, by the same rule (Frank's answers)", () => {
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

import { describe, expect, it } from "vitest";
import {
  ACCOUNT_PLACES,
  type AccountPlace,
  apiKeyRoutableByDefault,
  describeNotRoutableReason,
  EXISTING_KEYS_TAKE_NEW_DEFAULT,
  type NotRoutableReason,
  PLACED_ROWS_STAY_ROUTABLE,
  resolveAccountRoutability,
} from "./account-routability.js";

const KEY = { kind: "chat" as const, accountKind: "api" as const };

describe("the routable-account rule (canon)", () => {
  it("keeps an API key beside a plan account of the same provider out of automatic use, however the row came", () => {
    for (const origin of ["placed", "default"] as const) {
      expect(resolveAccountRoutability({ ...KEY, origin, planBesideOnProvider: true, planServesKind: true })).toEqual({
        routable: false,
        reason: "key_beside_plan",
      });
    }
  });

  it("leaves an API key routable when no plan account serves anywhere (an instance with only keys)", () => {
    for (const origin of ["placed", "default"] as const) {
      expect(resolveAccountRoutability({ ...KEY, origin, planBesideOnProvider: false, planServesKind: false })).toEqual(
        {
          routable: true,
        },
      );
    }
  });

  it("keeps a key on another provider out of a row Player One chose by itself when a plan serves chat", () => {
    expect(
      resolveAccountRoutability({ ...KEY, origin: "default", planBesideOnProvider: false, planServesKind: true }),
    ).toEqual({ routable: false, reason: "plan_serves_kind" });
  });

  it("keeps a key routable in a row the operator wrote when no plan account of that provider serves it", () => {
    expect(
      resolveAccountRoutability({ ...KEY, origin: "placed", planBesideOnProvider: false, planServesKind: true }),
    ).toEqual({ routable: true });
  });

  it("never keeps a subscription, an included account or an account with no kind out by default", () => {
    for (const accountKind of ["subscription", "included", undefined] as const) {
      expect(
        resolveAccountRoutability({
          kind: "chat",
          accountKind,
          origin: "default",
          planBesideOnProvider: true,
          planServesKind: true,
        }),
      ).toEqual({ routable: true });
    }
  });

  it("lets the operator's place win over the default, both ways", () => {
    expect(
      resolveAccountRoutability({
        ...KEY,
        place: "routable",
        origin: "default",
        planBesideOnProvider: true,
        planServesKind: true,
      }),
    ).toEqual({ routable: true });
    expect(
      resolveAccountRoutability({
        kind: "chat",
        accountKind: "subscription",
        place: "not_routable",
        origin: "default",
        planBesideOnProvider: false,
        planServesKind: false,
      }),
    ).toEqual({ routable: false, reason: "placed_by_operator" });
  });

  it("says each reason in a sentence", () => {
    const reasons: NotRoutableReason[] = ["placed_by_operator", "key_beside_plan", "plan_serves_kind"];
    for (const reason of reasons) {
      expect(describeNotRoutableReason(reason).length).toBeGreaterThan(10);
    }
  });

  it("knows two places", () => {
    const places: readonly AccountPlace[] = ACCOUNT_PLACES;
    expect(places).toEqual(["routable", "not_routable"]);
  });
});

describe("the three defaults Frank left open (the plan's recommendations)", () => {
  // Each is one constant or one function, so another answer changes this file
  // and these tests and nothing else.
  it("1: an API key is not routable by default only for a kind a plan account also serves", () => {
    expect(apiKeyRoutableByDefault({ origin: "default", planBesideOnProvider: false, planServesKind: false })).toEqual({
      routable: true,
    });
    expect(apiKeyRoutableByDefault({ origin: "default", planBesideOnProvider: false, planServesKind: true })).toEqual({
      routable: false,
      reason: "plan_serves_kind",
    });
  });

  it("2: the keys already connected take the new default at the upgrade", () => {
    expect(EXISTING_KEYS_TAKE_NEW_DEFAULT).toBe(true);
  });

  it("3: a row the operator wrote into a chain stays routable", () => {
    expect(PLACED_ROWS_STAY_ROUTABLE).toBe(true);
  });
});

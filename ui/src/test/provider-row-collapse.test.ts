/**
 * #524: a Claude Max OAuth account rendering as non-subscription.
 *
 * `onboard.status` returns several rows for one provider -- a stored OAuth
 * profile plus an `ANTHROPIC_API_KEY` picked up from the instance environment.
 * Both pickers collapsed those rows LAST-WINS, and the env row is appended
 * after the profile rows, so the row that knew nothing about billing overwrote
 * the one that could prove a subscription.
 *
 * The seam is agreed with {9a2}, who owns the server half: env and config rows
 * never establish a billing story and never negate one; a profile row wins;
 * among profile rows an oauth one wins; ids compare normalised.
 */

import { describe, expect, it } from "vitest";

import {
  collapsePickerProviderRows,
  collapseProviderRows,
  isSubscriptionServed,
  providerRow,
} from "@/components/modelProviders";

/**
 * One row type for the fixtures, matching what `onboard.status` actually emits:
 * `type` is present on profile rows and absent on env rows.
 *
 * Annotated rather than inferred on purpose. A bare array literal widens to a
 * discriminated union, and reading `.type` off it fails to compile on the env
 * arm -- which is a true statement about the union and a useless one about the
 * fixture, since the whole point is that `collapseProviderRows` takes rows
 * where the field is optional.
 */
type Row = {
  provider: string;
  source: "profile" | "env" | "config";
  type?: string;
  accountPlan?: boolean;
  catalogueAccount?: unknown;
  place?: "routable" | "not_routable";
  routable?: boolean;
  uses?: { arc?: { allowed?: boolean } };
};

// The provider's catalogue account block, as the gateway attaches it to every
// row: an OAuth sign-in is a plan, an API key is per token.
const SIGN_IN_PLAN = { billingNote: "Sign-in billing.", plan: "oauth" };
const OAUTH_PROFILE: Row = { provider: "anthropic", source: "profile", type: "oauth", catalogueAccount: SIGN_IN_PLAN };
const ENV_ROW: Row = { provider: "anthropic", source: "env", catalogueAccount: SIGN_IN_PLAN };
const API_KEY_PROFILE: Row = {
  provider: "anthropic",
  source: "profile",
  type: "api_key",
  catalogueAccount: SIGN_IN_PLAN,
};

describe("collapsing onboard.status rows", () => {
  // The issue itself, in the order the wire actually produces: profile first,
  // env appended.
  it("does not let a typeless env row displace an OAuth profile", () => {
    const map = collapseProviderRows([OAUTH_PROFILE, ENV_ROW]);

    expect(providerRow(map, "anthropic")?.type).toBe("oauth");
    expect(isSubscriptionServed(providerRow(map, "anthropic"))).toBe(true);
  });

  // Order must not decide it either way -- a fix that only worked because the
  // env row happened to come second would still be last-wins.
  it("is unaffected by the order the rows arrive in", () => {
    const map = collapseProviderRows([ENV_ROW, OAUTH_PROFILE]);

    expect(providerRow(map, "anthropic")?.type).toBe("oauth");
  });

  it("prefers an OAuth profile over an API-key profile", () => {
    expect(collapseProviderRows([API_KEY_PROFILE, OAUTH_PROFILE]).get("anthropic")?.type).toBe(
      "oauth",
    );
    expect(collapseProviderRows([OAUTH_PROFILE, API_KEY_PROFILE]).get("anthropic")?.type).toBe(
      "oauth",
    );
  });

  // Env rows still have to work when they are all there is, or this fix would
  // hide providers that only exist in the environment.
  it("keeps an env row when the provider has no profile row", () => {
    const map = collapseProviderRows([ENV_ROW]);

    expect(providerRow(map, "anthropic")).toEqual(ENV_ROW);
  });

  // Operators can name profiles, and an id differing only by case is the same
  // provider -- the alias trap that has bitten the off-state surfaces before.
  it("matches provider ids normalised, not by exact string", () => {
    const map = collapseProviderRows([{ ...OAUTH_PROFILE, provider: " Anthropic " }]);

    expect(providerRow(map, "anthropic")?.type).toBe("oauth");
    expect(providerRow(map, "ANTHROPIC")?.type).toBe("oauth");
  });

  // Ties keep the first row, so this only ever refuses a downgrade -- it does
  // not otherwise reorder what the wire sent.
  it("keeps the first of two equally informative rows", () => {
    const first: Row & { tag: string } = {
      provider: "xai",
      source: "profile",
      type: "oauth",
      tag: "first",
    };
    const second: Row & { tag: string } = { ...first, tag: "second" };

    expect(collapseProviderRows([first, second]).get("xai")?.tag).toBe("first");
  });

  // An account the operator marked on a plan proves a subscription too, so it
  // must not lose the collapse to an unmarked key of the same provider.
  it("prefers a profile marked on a plan over an unmarked one", () => {
    const switchBlock = { billingNote: "Either.", accountPlan: true };
    const metered: Row = { provider: "fixture-switch", source: "profile", type: "api_key", catalogueAccount: switchBlock };
    const flat: Row = { ...metered, accountPlan: true };
    for (const rows of [
      [metered, flat],
      [flat, metered],
    ]) {
      const map = collapseProviderRows(rows);
      expect(providerRow(map, "fixture-switch")?.accountPlan).toBe(true);
      expect(isSubscriptionServed(providerRow(map, "fixture-switch"))).toBe(true);
    }
    expect(isSubscriptionServed(metered)).toBe(false);
  });

  // T-1207: an account switched off in Arc must not displace an active account
  // for the same provider's group header, even when the off account is OAuth.
  it("prefers accounts usable in Arc over higher-ranked accounts switched off in Arc", () => {
    const offOauth: Row = {
      provider: "xai",
      source: "profile",
      type: "oauth",
      uses: { arc: { allowed: false } },
    };
    const activeKey: Row = {
      provider: "xai",
      source: "profile",
      type: "api_key",
      uses: { arc: { allowed: true } },
    };
    expect(collapseProviderRows([offOauth, activeKey]).get("xai")?.type).toBe("api_key");
    expect(collapseProviderRows([activeKey, offOauth]).get("xai")?.type).toBe("api_key");

    // When every row for the provider is off in Arc, fall back to credentialRank.
    const offKey: Row = {
      provider: "xai",
      source: "profile",
      type: "api_key",
      uses: { arc: { allowed: false } },
    };
    expect(collapseProviderRows([offKey, offOauth]).get("xai")?.type).toBe("oauth");
  });

  // Real runtime wire shape (`runtime/src/agents/auth-profiles/routability.ts`
  // `profileRoutabilityOfKind` -> `onboard-status.ts` `routabilityFields` ->
  // `onboard-account-use.ts` `withAccountUses`): an account switched off in Arc
  // always arrives with `routable: false` and `uses.arc.allowed: false`, while
  // keeping its stored `place`. `collapseProviderRows` deliberately keeps an
  // on-in-Arc key ahead of an off-in-Arc plan for its non-picker callers
  // (AlsoUsedAutomatically, ModelRoutingEditor) so active chat switches never
  // read "Subscription" next to a pay-per-use key.
  it("keeps an on-in-Arc only-when-picked key ahead of an off-in-Arc plan for non-picker callers", () => {
    const offPlacedPlan: Row = {
      provider: "xai",
      source: "profile",
      type: "oauth",
      place: "routable",
      routable: false,
      uses: { arc: { allowed: false } },
    };
    const keptOutKey: Row = {
      provider: "xai",
      source: "profile",
      type: "api_key",
      place: "not_routable",
      routable: false,
      uses: { arc: { allowed: true } },
    };
    expect(collapseProviderRows([offPlacedPlan, keptOutKey]).get("xai")?.type).toBe("api_key");
    expect(collapseProviderRows([keptOutKey, offPlacedPlan]).get("xai")?.type).toBe("api_key");

    const placedActiveKey: Row = {
      ...keptOutKey,
      place: "routable",
      routable: true,
    };
    expect(collapseProviderRows([offPlacedPlan, placedActiveKey]).get("xai")?.type).toBe("api_key");
  });

  it("survives an absent provider list", () => {
    expect(collapseProviderRows(undefined).size).toBe(0);
    expect(providerRow(collapseProviderRows(null), "anthropic")).toBeUndefined();
  });
});

describe("collapsing onboard.status rows for the model pickers", () => {
  // Real wire rows from `profileRoutabilityOfKind` (`routability.ts:1217-1240`),
  // `routabilityFields` (`onboard-status.ts:115-139`) and `withAccountUses`
  // (`onboard-account-use.ts:37-65`): every off-in-Arc row carries `routable: false`.
  const OFF_PLACED_PLAN: Row = {
    provider: "xai",
    source: "profile",
    type: "oauth",
    place: "routable",
    routable: false,
    uses: { arc: { allowed: false } },
  };
  const OFF_NEVER_PLACED_PLAN: Row = {
    provider: "xai",
    source: "profile",
    type: "oauth",
    routable: false,
    uses: { arc: { allowed: false } },
  };
  const ACTIVE_PLAN: Row = {
    provider: "xai",
    source: "profile",
    type: "oauth",
    place: "routable",
    routable: true,
    uses: { arc: { allowed: true } },
  };
  const KEPT_OUT_KEY: Row = {
    provider: "xai",
    source: "profile",
    type: "api_key",
    place: "not_routable",
    routable: false,
    uses: { arc: { allowed: true } },
  };
  const PLACED_ACTIVE_KEY: Row = {
    provider: "xai",
    source: "profile",
    type: "api_key",
    place: "routable",
    routable: true,
    uses: { arc: { allowed: true } },
  };
  const OFF_KEPT_OUT_KEY: Row = {
    provider: "xai",
    source: "profile",
    type: "api_key",
    place: "not_routable",
    routable: false,
    uses: { arc: { allowed: false } },
  };
  // Disabled upstream / switched off by provider (`routability.ts:1226-1233`):
  // `routable: false`, but `uses.arc.allowed` stays `true`.
  const PROVIDER_OFF_PLAN: Row = {
    provider: "xai",
    source: "profile",
    type: "oauth",
    place: "routable",
    routable: false,
    uses: { arc: { allowed: true } },
  };

  it("keeps a placed plan switched off in Arc over an only-when-picked API key regardless of row order", () => {
    expect(collapsePickerProviderRows([OFF_PLACED_PLAN, KEPT_OUT_KEY]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([KEPT_OUT_KEY, OFF_PLACED_PLAN]).get("xai")?.type).toBe("oauth");
  });

  it("keeps a never-placed plan switched off in Arc over an only-when-picked API key", () => {
    expect(collapsePickerProviderRows([OFF_NEVER_PLACED_PLAN, KEPT_OUT_KEY]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([KEPT_OUT_KEY, OFF_NEVER_PLACED_PLAN]).get("xai")?.type).toBe("oauth");
  });

  it("lets a placed active API key beat an off-in-Arc plan (placed or never placed)", () => {
    expect(collapsePickerProviderRows([OFF_PLACED_PLAN, PLACED_ACTIVE_KEY]).get("xai")?.type).toBe("api_key");
    expect(collapsePickerProviderRows([PLACED_ACTIVE_KEY, OFF_PLACED_PLAN]).get("xai")?.type).toBe("api_key");
    expect(collapsePickerProviderRows([OFF_NEVER_PLACED_PLAN, PLACED_ACTIVE_KEY]).get("xai")?.type).toBe("api_key");
    expect(collapsePickerProviderRows([PLACED_ACTIVE_KEY, OFF_NEVER_PLACED_PLAN]).get("xai")?.type).toBe("api_key");
  });

  it("keeps an active plan over an only-when-picked API key", () => {
    expect(collapsePickerProviderRows([ACTIVE_PLAN, KEPT_OUT_KEY]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([KEPT_OUT_KEY, ACTIVE_PLAN]).get("xai")?.type).toBe("oauth");
  });

  it("keeps the placed plan when both plan and key are off in Arc", () => {
    expect(collapsePickerProviderRows([OFF_PLACED_PLAN, OFF_KEPT_OUT_KEY]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([OFF_KEPT_OUT_KEY, OFF_PLACED_PLAN]).get("xai")?.type).toBe("oauth");
  });

  it("handles an account switched off by its provider (routable: false, not off in Arc)", () => {
    // Active placed key always wins over a provider-switched-off plan.
    expect(collapsePickerProviderRows([PROVIDER_OFF_PLAN, PLACED_ACTIVE_KEY]).get("xai")?.type).toBe("api_key");
    expect(collapsePickerProviderRows([PLACED_ACTIVE_KEY, PROVIDER_OFF_PLAN]).get("xai")?.type).toBe("api_key");
    // Beside an only-when-picked key, the placed plan stays selected without claiming Off in Arc.
    expect(collapsePickerProviderRows([PROVIDER_OFF_PLAN, KEPT_OUT_KEY]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([KEPT_OUT_KEY, PROVIDER_OFF_PLAN]).get("xai")?.type).toBe("oauth");
    expect(collapsePickerProviderRows([PROVIDER_OFF_PLAN, KEPT_OUT_KEY]).get("xai")?.uses?.arc?.allowed).toBe(true);
    // Beside an off-in-Arc placed plan, the on-in-Arc provider-switched-off row wins so Off in Arc is not shown.
    expect(collapsePickerProviderRows([OFF_PLACED_PLAN, PROVIDER_OFF_PLAN]).get("xai")?.uses?.arc?.allowed).toBe(true);
  });

  it("never lets an env row displace a stored profile row, even when the profile is off in Arc", () => {
    const xaiEnv: Row = { provider: "xai", source: "env" };
    expect(collapsePickerProviderRows([OFF_PLACED_PLAN, xaiEnv]).get("xai")?.source).toBe("profile");
    expect(collapsePickerProviderRows([xaiEnv, OFF_PLACED_PLAN]).get("xai")?.source).toBe("profile");
    expect(collapsePickerProviderRows([xaiEnv]).get("xai")).toEqual(xaiEnv);
  });

  it("survives an absent provider list", () => {
    expect(collapsePickerProviderRows(undefined).size).toBe(0);
    expect(providerRow(collapsePickerProviderRows(null), "xai")).toBeUndefined();
  });
});

describe("isSubscriptionServed reads the catalogue's account block, not a list of providers", () => {
  it("\"always\": every account of the provider, of any type or none", () => {
    const always = { billingNote: "Plan billing.", plan: "always" };
    expect(isSubscriptionServed({ catalogueAccount: always })).toBe(true);
    expect(isSubscriptionServed({ type: "api_key", catalogueAccount: always })).toBe(true);
  });

  it("\"oauth\": only a sign-in, OAuth or a static sign-in token", () => {
    expect(isSubscriptionServed({ type: "oauth", catalogueAccount: SIGN_IN_PLAN })).toBe(true);
    // A Claude setup token is stored as a static token: a sign-in on the subscription.
    expect(isSubscriptionServed({ type: "token", catalogueAccount: SIGN_IN_PLAN })).toBe(true);
    expect(isSubscriptionServed({ type: "api_key", catalogueAccount: SIGN_IN_PLAN })).toBe(false);
    expect(isSubscriptionServed({ catalogueAccount: SIGN_IN_PLAN })).toBe(false);
  });

  it("the per-account switch: only an account marked on, and only where the catalogue asks", () => {
    const switchBlock = { billingNote: "Either.", accountPlan: true };
    expect(isSubscriptionServed({ type: "api_key", accountPlan: true, catalogueAccount: switchBlock })).toBe(true);
    expect(isSubscriptionServed({ type: "api_key", catalogueAccount: switchBlock })).toBe(false);
    expect(isSubscriptionServed({ type: "api_key", accountPlan: true, catalogueAccount: { billingNote: "No." } })).toBe(
      false,
    );
  });

  it("reads per token for no block, an unknown plan kind or a malformed block", () => {
    expect(isSubscriptionServed(undefined)).toBe(false);
    expect(isSubscriptionServed({ type: "oauth" })).toBe(false);
    expect(isSubscriptionServed({ type: "oauth", catalogueAccount: { plan: "by-the-hour" } })).toBe(false);
    for (const malformed of [null, "always", ["always"], 7]) {
      expect(isSubscriptionServed({ type: "oauth", catalogueAccount: malformed })).toBe(false);
    }
  });
});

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

  it("keeps a placed account switched off in Arc over an only-when-picked API key", () => {
    const offPlacedPlan: Row = {
      provider: "xai",
      source: "profile",
      type: "oauth",
      place: "routable",
      routable: true,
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
    expect(collapseProviderRows([offPlacedPlan, keptOutKey]).get("xai")?.type).toBe("oauth");
    expect(collapseProviderRows([keptOutKey, offPlacedPlan]).get("xai")?.type).toBe("oauth");

    // Once the API key is itself placed for chat and usable in Arc, it takes over.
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

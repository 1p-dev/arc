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
type Row = { provider: string; source: "profile" | "env" | "config"; type?: string };

const OAUTH_PROFILE: Row = { provider: "anthropic", source: "profile", type: "oauth" };
const ENV_ROW: Row = { provider: "anthropic", source: "env" };
const API_KEY_PROFILE: Row = { provider: "anthropic", source: "profile", type: "api_key" };

describe("collapsing onboard.status rows", () => {
  // The issue itself, in the order the wire actually produces: profile first,
  // env appended.
  it("does not let a typeless env row displace an OAuth profile", () => {
    const map = collapseProviderRows([OAUTH_PROFILE, ENV_ROW]);

    expect(providerRow(map, "anthropic")?.type).toBe("oauth");
    expect(isSubscriptionServed("anthropic", providerRow(map, "anthropic")?.type)).toBe(true);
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

  it("survives an absent provider list", () => {
    expect(collapseProviderRows(undefined).size).toBe(0);
    expect(providerRow(collapseProviderRows(null), "anthropic")).toBeUndefined();
  });
});

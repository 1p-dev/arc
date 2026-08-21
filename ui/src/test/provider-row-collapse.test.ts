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

const OAUTH_PROFILE = { provider: "anthropic", source: "profile" as const, type: "oauth" };
const ENV_ROW = { provider: "anthropic", source: "env" as const };
const API_KEY_PROFILE = { provider: "anthropic", source: "profile" as const, type: "api_key" };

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
    const first = { provider: "xai", source: "profile" as const, type: "oauth", tag: "first" };
    const second = { provider: "xai", source: "profile" as const, type: "oauth", tag: "second" };

    expect(collapseProviderRows([first, second]).get("xai")?.tag).toBe("first");
  });

  it("survives an absent provider list", () => {
    expect(collapseProviderRows(undefined).size).toBe(0);
    expect(providerRow(collapseProviderRows(null), "anthropic")).toBeUndefined();
  });
});

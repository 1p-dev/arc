import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_REST_MAX_MS,
  clearRestingAccountsForTests,
  isAccountResting,
  noteAccountResting,
} from "./account-rest.js";
import { resolveAuthProfileOrder } from "./order.js";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

const NOW = Date.parse("2026-12-22T00:00:00.000Z");
const MODEL = "gpt-6.3-astra";
const A = "openai:a";
const B = "openai:b";
const C = "openai:c";

/** Three keys in the operator's order; C is at a real limit. */
function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [A]: { type: "api_key", provider: "openai", key: "sk-a" }, // secret-scan-ok
      [B]: { type: "api_key", provider: "openai", key: "sk-b" }, // secret-scan-ok
      [C]: { type: "api_key", provider: "openai", key: "sk-c" }, // secret-scan-ok
    },
    order: { openai: [A, B, C] },
    usageStats: { [C]: { modelCooldowns: { [MODEL]: { until: NOW + 3_600_000, reason: "usage_limit_reached" } } } },
  };
}

const pick = (over: Partial<Parameters<typeof selectAuthProfile>[0]> = {}) =>
  selectAuthProfile({ store: store(), provider: "openai", modelId: MODEL, now: NOW, ...over });
const rest = (profileId: string, forMs = 60_000) =>
  noteAccountResting({ profileId, modelId: MODEL, until: NOW + forMs, now: NOW });

afterEach(() => {
  clearRestingAccountsForTests();
});

describe("an account its router rests after a provider overload", () => {
  it("is passed over while another of the call's accounts can answer, for that model alone", () => {
    expect(pick().profileId).toBe(A);
    rest(A);
    expect(pick().profileId).toBe(B);
    expect(pick({ modelId: MODEL.toUpperCase() }).profileId).toBe(B);
    expect(pick({ modelId: "gpt-6-sol" }).profileId).toBe(A);
    // A caller that checks the model itself.
    expect(pick({ modelId: undefined, restingModelId: MODEL }).profileId).toBe(B);
  });

  it("stands behind the others in the order, and before one at a limit", () => {
    const order = (preferredProfile?: string) =>
      resolveAuthProfileOrder({ store: store(), provider: "openai", modelId: MODEL, now: NOW, preferredProfile });
    expect(order()).toEqual([A, B, C]);
    rest(A);
    expect(order()).toEqual([B, A, C]);
    expect(order(A)).toEqual([B, A, C]);
    rest(B);
    expect(order(A)).toEqual([A, B, C]);
  });

  it("comes first among resting ones when preferred, once an account that is left out no longer stands ahead", () => {
    const D = "openai:d";
    const held = (): AuthProfileStore => {
      const base = store();
      return {
        ...base,
        profiles: { ...base.profiles, [D]: { type: "api_key", provider: "openai", key: "sk-d" } }, // secret-scan-ok
        order: { openai: [D, B, A, C] },
        // Off in Arc: ordered with the others, then left out.
        arcUse: { [D]: { allowed: false, by: "operator", at: "2026-12-06T00:00:00Z" } },
      };
    };
    const order = (preferredProfile?: string) =>
      resolveAuthProfileOrder({ store: held(), provider: "openai", modelId: MODEL, now: NOW, preferredProfile });
    // Nothing rests: the operator's order, with a preferred account in front.
    expect(order()).toEqual([B, A, C]);
    expect(order(A)).toEqual([A, B, C]);
    // Another is awake: it goes first.
    rest(A);
    expect(order(A)).toEqual([B, A, C]);
    // Both rest: the preferred one goes first, and the one at its limit stays last.
    rest(B);
    expect(order(A)).toEqual([A, B, C]);
    expect(order(B)).toEqual([B, A, C]);
    expect(order()).toEqual([B, A, C]);
    // At its limit as well: resting does not put it in front.
    rest(C);
    expect(order(C)).toEqual([B, A, C]);
  });

  it("is still asked, as if nothing were noted, when no other can answer", () => {
    rest(A);
    rest(B);
    expect(pick()).toMatchObject({ profileId: A, allInCooldown: false, isProbe: false });
    expect(pick({ exclude: new Set([B]) })).toMatchObject({ profileId: A, allInCooldown: false, isProbe: false });
  });

  it("never brings in an account the call may not use", () => {
    rest(A);
    expect(pick({ allowedProfiles: [A] }).profileId).toBe(A);
    expect(pick({ listed: [A] }).profileId).toBe(A);
  });

  it("gives a chat's pinned account way like a cooled one, and takes the pin up again after", () => {
    rest(A);
    expect(pick({ preferredProfile: A, preferredSource: "user" })).toMatchObject({ profileId: B, yieldedFromPin: A });
    expect(pick({ preferredProfile: A, preferredSource: "user", now: NOW + 60_000 }).profileId).toBe(A);
  });

  it("is skipped for a minute at most, whatever the router states", () => {
    rest(A, 3_600_000);
    expect(isAccountResting(A, MODEL, NOW + ACCOUNT_REST_MAX_MS - 1)).toBe(true);
    expect(isAccountResting(A, MODEL, NOW + ACCOUNT_REST_MAX_MS)).toBe(false);
  });

  it("leaves nothing on the account for a page to show", () => {
    const held = store();
    const before = structuredClone(held);
    rest(A);
    pick({ store: held });
    expect(held).toEqual(before);
  });
});

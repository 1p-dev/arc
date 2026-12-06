import { describe, expect, it } from "vitest";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import { recordAccountUsesInStore } from "./account-use-upgrade.js";
import { accountUse } from "./account-use.js";
import { profileRoutabilityOfKind, providerRoutability } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// An upgrade never makes a pay-per-use account automatic for any kind; only the operator's yes may (the lead's rule,
// after a 16 Nov upgrade turned OpenRouter automatic with `by: "upgrade"`). The account-use upgrade (Use in Arc,
// T-1206, section 05) writes no place, no kind and no yes, and no "on" where a switch's default is already on.

const NOW = Date.parse("2026-12-06T23:30:00.000Z");
const KEY = "openai:billing";

/** A pay-per-use OpenAI key the operator never made automatic: placed only when picked, under the yes rule. */
function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: { [KEY]: { type: "api_key", provider: "openai", key: "test-openai-key" } }, // secret-scan-ok
    accountPlace: { [KEY]: "not_routable" },
    accountYesSince: Date.parse("2026-11-16T00:00:00.000Z"),
  } as AuthProfileStore;
}

describe("a pay-per-use key with no automatic place, after the upgrade", () => {
  it("is routable for exactly the kinds it was before, every kind", () => {
    const before = store();
    const after = store();
    expect(recordAccountUsesInStore(after, NOW)).toBeDefined();
    for (const kind of ROUTING_KINDS) {
      expect({ kind, account: profileRoutabilityOfKind({ store: after, profileId: KEY, kind }) }).toEqual({
        kind,
        account: profileRoutabilityOfKind({ store: before, profileId: KEY, kind }),
      });
      expect({ kind, provider: providerRoutability({ store: after, provider: "openai", kind, now: NOW }) }).toEqual({
        kind,
        provider: providerRoutability({ store: before, provider: "openai", kind, now: NOW }),
      });
    }
  });

  it("gets no place, no yes, no Use in Arc, no agents switch, and no unattended or others' use written", () => {
    const after = store();
    recordAccountUsesInStore(after, NOW);
    const { accountUseSince, ...rest } = after;
    expect(accountUseSince).toBe(NOW);
    expect(rest).toEqual(store());
  });

  it("reads both switches unset and allowed, exactly as before", () => {
    const before = store();
    const after = store();
    recordAccountUsesInStore(after, NOW);
    for (const kind of ["arc", "agents", "unattended", "others"] as const) {
      expect(accountUse(after, KEY, kind)).toEqual(accountUse(before, KEY, kind));
    }
    expect(accountUse(after, KEY, "unattended")).toMatchObject({ allowed: true, default: "on" });
    expect(accountUse(after, KEY, "unattended")?.setting).toBeUndefined();
    expect(accountUse(after, KEY, "others")).toMatchObject({ allowed: true, default: "on" });
    expect(accountUse(after, KEY, "others")?.setting).toBeUndefined();
  });
});

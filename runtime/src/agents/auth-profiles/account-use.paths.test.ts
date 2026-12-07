import { describe, expect, it } from "vitest";
import { resolveAuthProfileOrder, resolveAuthProfileOrderForUse } from "./order.js";
import { partitionRoutableProfiles, profileRoutabilityOfKind, providerRoutability } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// Use in Arc (T-1206, 03 rows 1, 3, 10, 11): an account off in Arc leaves every account choice, named or pinned or
// not, through the one decider the order and the place readers ask.

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "groq:off": { type: "api_key", provider: "groq", key: "test-off" }, // secret-scan-ok
      "groq:on": { type: "api_key", provider: "groq", key: "test-on" }, // secret-scan-ok
    },
    order: { groq: ["groq:off", "groq:on"] },
    arcUse: { "groq:off": OFF },
  };
}

describe("an account off in Arc leaves every order", () => {
  it("the plain order, a preferred account and a named pin", () => {
    const held = store();
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual(["groq:on"]);
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", preferredProfile: "groq:off" })).toEqual([
      "groq:on",
    ]);
    expect(
      resolveAuthProfileOrderForUse({ store: held, provider: "groq", routableFor: "chat", named: ["groq:off"] }).order,
    ).toEqual(["groq:on"]);
  });

  it("a harness's own list and a payer-affinity allowlist", () => {
    const held = store();
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", listed: ["groq:off", "groq:on"] })).toEqual([
      "groq:on",
    ]);
    expect(resolveAuthProfileOrder({ store: held, provider: "groq", allowedProfiles: ["groq:off"] })).toEqual([]);
  });

  it("the partition drops it even when named", () => {
    const held = store();
    const partition = partitionRoutableProfiles({
      store: held,
      provider: "groq",
      kind: "image-description",
      order: ["groq:off", "groq:on"],
      named: ["groq:off"],
    });
    expect(partition.routable).toEqual(["groq:on"]);
  });

  it("a provider whose every account is off is no provider with nothing to judge", () => {
    const held: AuthProfileStore = { ...store(), arcUse: { "groq:off": OFF, "groq:on": OFF } };
    const answer = providerRoutability({ store: held, provider: "groq", kind: "chat" });
    expect(answer).toMatchObject({ routable: false, notUsedInArc: true, canBill: true });
    expect(profileRoutabilityOfKind({ store: held, profileId: "groq:off", kind: "chat" })).toMatchObject({
      routable: false,
      notUsedInArc: true,
    });
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual([]);
  });

  it("an account switched back on returns", () => {
    const held: AuthProfileStore = {
      ...store(),
      arcUse: { "groq:off": { ...OFF, allowed: true } },
    };
    expect(resolveAuthProfileOrder({ store: held, provider: "groq" })).toEqual(["groq:off", "groq:on"]);
  });
});

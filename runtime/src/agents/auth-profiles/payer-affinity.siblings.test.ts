import { describe, expect, it } from "vitest";
import { resolvePayerAffinityProfiles, resolvePayerAffinityProfilesForSet } from "./payer-affinity.js";
import type { AuthProfileStore } from "./types.js";

// Arc's own sibling rotation (Use in Arc 03 row 8): a failing router account may move its model to another account of
// the same router and provider, but never onto one that is off. Claude router copies stand in; no real account is read.

const NOW = 1_800_000_000_000;

function routerCopy(prefix: string, extra: Record<string, unknown> = {}) {
  return {
    type: "api_key",
    provider: "anthropic",
    keyRef: { source: "vault", provider: "player-one", id: "k" },
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix, ref: `ref-${prefix}`, label: "CLIProxyAPI" },
    ...extra,
  };
}

const A1 = "anthropic:via:cliproxy:a1";
const A2 = "anthropic:via:cliproxy:a2";
const A3 = "anthropic:via:cliproxy:a3";

function store(extra: Partial<AuthProfileStore> = {}, a3: Record<string, unknown> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: { [A1]: routerCopy("a1"), [A2]: routerCopy("a2"), [A3]: routerCopy("a3", a3) },
    ...extra,
  } as unknown as AuthProfileStore;
}

const siblings = (s: AuthProfileStore) =>
  resolvePayerAffinityProfiles({
    store: s,
    profileId: A1,
    provider: "anthropic",
    modelId: "claude-opus-5-5",
    includeSameConnectionSiblings: true,
    now: NOW,
  });

describe("sibling rotation never moves a turn onto an account that is off", () => {
  it("takes the pinned account first, then every same-router sibling that serves the model", () => {
    expect(siblings(store())).toEqual([A1, A2, A3]);
  });

  it("leaves out a sibling the operator turned off, for good or until a time still ahead", () => {
    expect(siblings(store({ operatorDisabled: { [A2]: { setAt: NOW - 1 } } } as Partial<AuthProfileStore>))).toEqual([
      A1,
      A3,
    ]);
    expect(
      siblings(store({ operatorDisabled: { [A2]: { setAt: NOW - 1, until: NOW + 60_000 } } } as Partial<AuthProfileStore>)),
    ).toEqual([A1, A3]);
    // A timed turn-off that has run out lets it back in.
    expect(
      siblings(store({ operatorDisabled: { [A2]: { setAt: NOW - 120_000, until: NOW - 60_000 } } } as Partial<AuthProfileStore>)),
    ).toEqual([A1, A2, A3]);
  });

  it("leaves out a sibling the router has switched off", () => {
    expect(siblings(store({}, { display: { status: "disabled_upstream" } }))).toEqual([A1, A2]);
  });

  it("keeps the pinned account itself: the person's own pick is never dropped here", () => {
    const s = store({ operatorDisabled: { [A1]: { setAt: NOW - 1 } } } as Partial<AuthProfileStore>);
    expect(siblings(s)[0]).toBe(A1);
    expect(
      resolvePayerAffinityProfilesForSet({
        store: s,
        profileIds: [A1],
        provider: "anthropic",
        modelId: "claude-opus-5-5",
        includeSameConnectionSiblings: true,
      }),
    ).toEqual([A1, A2, A3]);
  });
});

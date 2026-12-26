import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./types.js";

// A fixture vendor whose catalogue file rules out automated account rotation, as Google Antigravity's does (D-1126);
// every other provider reads the real catalogue.
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...real,
    curatedProviderAccount: (provider: string) =>
      provider === "fixture-no-rotation" ? { noAccountRotation: true as const } : real.curatedProviderAccount(provider),
  };
});

const { resolvePayerAffinityProfiles, resolvePayerAffinityProfilesForSet } = await import("./payer-affinity.js");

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
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `ref-${prefix}`,
      label: "CLIProxyAPI",
    },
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
      siblings(
        store({ operatorDisabled: { [A2]: { setAt: NOW - 1, until: NOW + 60_000 } } } as Partial<AuthProfileStore>),
      ),
    ).toEqual([A1, A3]);
    // A timed turn-off that has run out lets it back in.
    expect(
      siblings(
        store({
          operatorDisabled: { [A2]: { setAt: NOW - 120_000, until: NOW - 60_000 } },
        } as Partial<AuthProfileStore>),
      ),
    ).toEqual([A1, A2, A3]);
  });

  it("leaves out a sibling that is off in Arc", () => {
    const off = { [A2]: { allowed: false, by: "operator", at: "2026-12-06T16:00:00.000Z" } };
    expect(siblings(store({ arcUse: off } as Partial<AuthProfileStore>))).toEqual([A1, A3]);
  });

  it("leaves out a sibling that is only when picked, unless the caller has its own list of accounts", () => {
    const s = store({ accountPlace: { [A1]: "not_routable", [A2]: "not_routable" } } as Partial<AuthProfileStore>);
    expect(siblings(s)).toEqual([A1, A3]);
    const ask = { store: s, provider: "anthropic", includeSameConnectionSiblings: true, onlyWhenPickedToo: true };
    expect(resolvePayerAffinityProfilesForSet({ ...ask, profileIds: [A1] })).toEqual([A1, A2, A3]);
  });

  it("rotates nothing for a vendor whose catalogue says noAccountRotation, even with every sibling on", () => {
    const vendor = (prefix: string) => ({ ...routerCopy(prefix), provider: "fixture-no-rotation" });
    const s = {
      version: 1,
      profiles: {
        "fixture-no-rotation:via:cliproxy:a1": vendor("a1"),
        "fixture-no-rotation:via:cliproxy:a2": vendor("a2"),
      },
    } as unknown as AuthProfileStore;
    const ask = {
      store: s,
      provider: "fixture-no-rotation",
      modelId: "claude-opus-5-5",
      includeSameConnectionSiblings: true,
    };
    expect(resolvePayerAffinityProfiles({ ...ask, profileId: "fixture-no-rotation:via:cliproxy:a1" })).toEqual([
      "fixture-no-rotation:via:cliproxy:a1",
    ]);
    expect(resolvePayerAffinityProfilesForSet({ ...ask, profileIds: ["fixture-no-rotation:via:cliproxy:a1"] })).toEqual(
      ["fixture-no-rotation:via:cliproxy:a1"],
    );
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

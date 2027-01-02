import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { KNOWN_PROVIDERS } from "../agents/providers/known-providers.js";
import type { AccountWalkPreferences } from "./protocol-proxy-account-walk.js";

// What a harness's pool asks of the Anthropic account walk (`harness-pool/pool.ts`): the account it is on is
// preferred while usable, an account resting until a reset its provider stated is skipped without a probe, and a
// wait-mode caller is held to one account. The selector is the runtime's own, driven with a real store; only the
// credential resolution is doubled (see protocol-proxy-account-walk.test.ts).

const auth = vi.hoisted(() => ({ resolveApiKeyForProvider: vi.fn() }));

vi.mock("../agents/model-auth.js", () => ({ resolveApiKeyForProvider: auth.resolveApiKeyForProvider }));
vi.mock("../agents/agent-paths.js", () => ({ resolvePlayerOneCodingAgentDir: () => "/test/agent" }));
vi.mock("../agents/auth-profiles.js", () => ({ ensureAuthProfileStore: () => ({ version: 1, profiles: {} }) }));

const HOUR = 60 * 60 * 1000;

/** The row the walk's accounts go to: Anthropic's own, so its sign-ins may go there (sign-in-destination.ts). */
const CLAUDE_ROW = { provider: "anthropic", api: "anthropic-messages", baseUrl: KNOWN_PROVIDERS.anthropic.baseUrl };

function oauth(name: string) {
  return { type: "oauth", provider: "anthropic", access: `tok-${name}`, refresh: "r", expires: Date.now() + HOUR };
}

function store(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: { "anthropic-a": oauth("a"), "anthropic-b": oauth("b") },
    order: { anthropic: ["anthropic-a", "anthropic-b"] },
    ...over,
  } as AuthProfileStore;
}

async function drain(walk: { next: () => Promise<{ profileId?: string } | undefined> }) {
  const seen: Array<string | undefined> = [];
  for (let account = await walk.next(); account; account = await walk.next()) {
    seen.push(account.profileId);
  }
  return seen;
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => ({
    apiKey: params.profileId ? `sk-ant-oat-${params.profileId}` : "sk-ant-api-env", // secret-scan-ok: test fixture
    profileId: params.profileId,
  }));
});

async function walkOf(s: AuthProfileStore, prefs: AccountWalkPreferences) {
  const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
  return createAccountWalk({ provider: "anthropic", model: CLAUDE_ROW, store: s, agentDir: "/test/agent", ...prefs });
}

describe("a harness's pool, on the account walk", () => {
  it("serves the account the key is on while it is usable, though the order puts another first", async () => {
    const walk = await walkOf(store(), { preferredProfile: "anthropic-b", probeStatedRest: false });
    expect((await walk.next())?.profileId).toBe("anthropic-b");
  });

  it("asks an account the owner keeps back after the list's others, unless the key is on it", async () => {
    const cfg = { auth: { placement: { strategy: "reserve" as const, reserve: "anthropic-a" } } };
    const { createAccountWalk } = await import("./protocol-proxy-account-walk.js");
    const walk = (prefs: AccountWalkPreferences) =>
      createAccountWalk({
        cfg,
        provider: "anthropic",
        model: CLAUDE_ROW,
        store: store(),
        agentDir: "/test/agent",
        ...prefs,
      });
    const listed = ["anthropic-a", "anthropic-b"];
    expect(await drain(walk({ listed }))).toEqual(["anthropic-b", "anthropic-a"]);
    expect(await drain(walk({}))).toEqual(["anthropic-b", "anthropic-a"]);
    expect(await drain(walk({ listed, preferredProfile: "anthropic-a" }))).toEqual(listed);
  });

  it("moves off the account the key is on when it is resting, to the next that is usable", async () => {
    const resting = store({
      usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    const walk = await walkOf(resting, { preferredProfile: "anthropic-b", probeStatedRest: false });
    expect(await drain(walk)).toEqual(["anthropic-a"]);
  });

  it("skips a resting account and spends no probe on it when every account is resting", async () => {
    const allResting = store({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + 2 * HOUR, usageCooldownReason: "5h-limit" },
        "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" },
      },
    });
    const walk = await walkOf(allResting, { probeStatedRest: false });
    expect(await drain(walk)).toEqual([]);
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it("still offers the one probe to a caller that is not a harness", async () => {
    const allResting = store({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + 2 * HOUR, usageCooldownReason: "5h-limit" },
        "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "weekly-limit" },
      },
    });
    expect(await drain(await walkOf(allResting, {}))).toHaveLength(1);
  });

  it("holds a waiting harness to its own account: resting, the walk ends rather than moving to the healthy one", async () => {
    const resting = store({
      usageStats: { "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
    });
    const walk = await walkOf(resting, {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect(await drain(walk)).toEqual([]);
    // The environment ladder is for an instance with no accounts, and must not hand the resting one back.
    expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
  });

  it("holds a waiting harness to its own account, and offers that one only", async () => {
    const walk = await walkOf(store(), {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect(await drain(walk)).toEqual(["anthropic-a"]);
  });

  it("ignores a restriction to an account that is no longer in the pool", async () => {
    const walk = await walkOf(store(), { restrictTo: "anthropic-gone", probeStatedRest: false });
    expect(await drain(walk)).toEqual(["anthropic-a", "anthropic-b"]);
  });

  it("spends the one probe on an account whose rest the runtime only inferred, passing over a stated reset", async () => {
    // The stated one is the account the key is on and the sooner to return, so it is the selector's probe target.
    const mixed = store({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + HOUR / 2, usageCooldownReason: "5h-limit" },
        "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    const walk = await walkOf(mixed, { preferredProfile: "anthropic-a", probeStatedRest: false });
    const probe = await walk.next();
    expect([probe?.profileId, probe?.isProbe]).toEqual(["anthropic-b", true]);
    expect(await walk.next()).toBeUndefined();
  });

  it("probes a waiting harness's own account when its rest is only inferred", async () => {
    const resting = store({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    const walk = await walkOf(resting, {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect(await drain(walk)).toEqual(["anthropic-a"]);
  });

  it("goes on to what it held back when the restriction is lifted after the held account was the probe", async () => {
    const resting = store({
      usageStats: {
        "anthropic-a": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "rate-limit-burst" },
      },
    });
    const walk = await walkOf(resting, {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect((await walk.next())?.isProbe).toBe(true);
    walk.liftRestriction();
    expect(await drain(walk)).toEqual(["anthropic-b"]);
  });

  describe("held to the account a routing entry names", () => {
    const HELD = { preferredProfile: "anthropic-b", holdTo: "anthropic-b", probeStatedRest: false };

    it("offers that account alone while it is at no limit, and nothing after it refuses", async () => {
      const walk = await walkOf(store(), HELD);
      expect((await walk.next())?.profileId).toBe("anthropic-b");
      // What a refusal that is no limit does: it lifts a wait's restriction, and not this hold.
      walk.liftRestriction();
      expect(await walk.next()).toBeUndefined();
    });

    it("goes on to an account of the same payer after a refusal, and to no other", async () => {
      const three = store();
      three.profiles = { ...three.profiles, "anthropic-c": oauth("c") } as never;
      // The pool's own list, as `openHarnessPool` hands it to every held walk.
      const listed = ["anthropic-a", "anthropic-b", "anthropic-c"];
      const walk = await walkOf(three, { ...HELD, listed, holdWith: ["anthropic-b", "anthropic-c"] });
      expect(await drain(walk)).toEqual(["anthropic-b", "anthropic-c"]);
    });

    it("offers no other account, nor the environment's key, when that one is not in the store", async () => {
      expect(await drain(await walkOf(store(), { ...HELD, holdTo: "anthropic-gone" }))).toEqual([]);
      expect(auth.resolveApiKeyForProvider).not.toHaveBeenCalled();
    });

    it("offers no other account when its credential will not resolve", async () => {
      auth.resolveApiKeyForProvider.mockRejectedValue(new Error("sign-in could not be refreshed"));
      expect(await drain(await walkOf(store(), HELD))).toEqual([]);
      expect(auth.resolveApiKeyForProvider.mock.calls.map(([params]) => params.profileId)).toEqual(["anthropic-b"]);
    });

    it("offers no other account while that one rests after a failure that is no limit", async () => {
      const failed = store({ usageStats: { "anthropic-b": { cooldownUntil: Date.now() + HOUR } } });
      expect(await drain(await walkOf(failed, HELD))).not.toContain("anthropic-a");
    });

    it("offers the others once that account rests at its usage limit", async () => {
      const resting = store({
        usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
      });
      expect(await drain(await walkOf(resting, HELD))).toEqual(["anthropic-a"]);
    });

    it("offers no other account when that one is switched off, though it still carries a limit", async () => {
      const off = store({
        usageStats: { "anthropic-b": { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
        operatorDisabled: { "anthropic-b": { setAt: 1 } },
      });
      expect(await drain(await walkOf(off, HELD))).toEqual([]);
    });

    it("offers the others once it is told of a limit that rests nothing", async () => {
      const walk = await walkOf(store(), HELD);
      expect((await walk.next())?.profileId).toBe("anthropic-b");
      walk.releaseHoldAtLimit?.();
      expect(await drain(walk)).toEqual(["anthropic-a"]);
    });
  });

  it("is held no longer to an account whose credential will not resolve", async () => {
    auth.resolveApiKeyForProvider.mockImplementation(async (params: { profileId?: string }) => {
      if (params.profileId === "anthropic-a") {
        throw new Error("sign-in could not be refreshed");
      }
      return { apiKey: `sk-ant-oat-${params.profileId}`, profileId: params.profileId }; // secret-scan-ok: test fixture
    });
    const walk = await walkOf(store(), {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect(await drain(walk)).toEqual(["anthropic-b"]);
  });

  it("offers the accounts it held back once the restriction is lifted", async () => {
    const walk = await walkOf(store(), {
      preferredProfile: "anthropic-a",
      restrictTo: "anthropic-a",
      probeStatedRest: false,
    });
    expect((await walk.next())?.profileId).toBe("anthropic-a");
    walk.liftRestriction();
    expect(await drain(walk)).toEqual(["anthropic-b"]);
  });
});

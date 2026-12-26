import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...real,
    curatedProviderAccount: (provider: string) =>
      provider === "fixture-no-rotation" ? { noAccountRotation: true as const } : real.curatedProviderAccount(provider),
  };
});

const { accountAtLimit, entryHoldOf, entryProblemOf, namedEntryStop, restsAtNoLimit } =
  await import("./entry-account.js");
const { samePayerAs } = await import("./same-payer.js");

const HOUR = 60 * 60 * 1000;
const MODEL = "anthropic/claude-opus-5-5";
const storeWith = (usageStats: Record<string, unknown> = {}) =>
  ({ version: 1, profiles: {}, usageStats }) as unknown as AuthProfileStore;
const atLimit = { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" };
const entry = (profileId?: string) => ({ model: MODEL, ...(profileId ? { profileId } : {}) });

describe("the accounts that pay as a named one does", () => {
  const routed = (provider: string, prefix: string, router = "cliproxy:default") => ({
    type: "api_key",
    provider,
    key: "k", // secret-scan-ok: inert unit fixture
    servedModels: [],
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId: router, prefix, ref: prefix, label: "CLIProxyAPI" },
  });
  const among = (provider: string, profileId: string) => {
    const ids = { first: `${provider}:via:cliproxy:a1`, second: `${provider}:via:cliproxy:a2` };
    const store = {
      version: 1,
      profiles: {
        [`${provider}:direct`]: { type: "api_key", provider, key: "k" }, // secret-scan-ok: inert unit fixture
        [ids.second]: routed(provider, "a2"),
        [ids.first]: routed(provider, "a1"),
        [`${provider}:via:cliproxy:b1`]: routed(provider, "b1", "cliproxy:other"),
      },
    } as unknown as AuthProfileStore;
    return samePayerAs({ store, profileId, provider });
  };

  it("are the named one, then its router's others, and no direct account or another router's", () => {
    expect(among("anthropic", "anthropic:via:cliproxy:a1")).toEqual([
      "anthropic:via:cliproxy:a1",
      "anthropic:via:cliproxy:a2",
    ]);
    expect(among("anthropic", "anthropic:direct")).toEqual(["anthropic:direct"]);
  });

  it("are the named one alone where the provider allows no move between accounts", () => {
    const named = "fixture-no-rotation:via:cliproxy:a1";
    expect(among("fixture-no-rotation", named)).toEqual([named]);
  });
});

describe("the account a routing entry names", () => {
  it("is at its limit while its usage window or one on this model stands, and not after a failure", () => {
    const store = storeWith({
      window: atLimit,
      model: { modelCooldowns: { "claude-opus-5-5": { until: Date.now() + HOUR, reason: "weekly-limit" } } },
      failed: { cooldownUntil: Date.now() + HOUR },
      noSignIn: { modelCooldowns: { "claude-opus-5-5": { until: Date.now() + HOUR, reason: "auth_not_found" } } },
    });
    expect(accountAtLimit(store, "window", "claude-opus-5-5")).toBe(true);
    expect(accountAtLimit(store, "model", "claude-opus-5-5")).toBe(true);
    expect(accountAtLimit(store, "model", "claude-sonnet-5-5")).toBe(false);
    expect(accountAtLimit(store, "failed", "claude-opus-5-5")).toBe(false);
    // A router rests an account on a model it has no sign-in for, too.
    expect(accountAtLimit(store, "noSignIn", "claude-opus-5-5")).toBe(false);
    const atNoLimit = (id: string) => restsAtNoLimit(store, id, "claude-opus-5-5");
    expect(["window", "model", "failed", "noSignIn", "fresh"].filter(atNoLimit)).toEqual(["failed", "noSignIn"]);
  });

  it("goes first, then the account the next entry for that model names, at a limit", () => {
    const hold = (usageStats: Record<string, unknown>, waits = false, usable = true) =>
      entryHoldOf({
        entries: [entry("a"), entry("b")],
        provider: "anthropic",
        store: storeWith(usageStats),
        waits,
        usable: () => usable,
      });
    expect(hold({})).toEqual({ first: entry("a"), entry: entry("a") });
    expect(hold({ a: atLimit })).toEqual({ first: entry("a"), entry: entry("b") });
    expect(hold({ a: atLimit, b: atLimit })).toEqual({ first: entry("a"), entry: entry("a") });
    expect(hold({ a: atLimit }, true)).toEqual({ first: entry("a"), entry: entry("a") });
    // One that can't be used holds the request, whatever limit it still carries.
    expect(hold({ a: atLimit }, false, false)).toEqual({ first: entry("a"), entry: entry("a") });
  });

  it("is none where the session's own entry names none", () => {
    const store = storeWith();
    expect(
      entryHoldOf({ entries: [entry(), entry("b")], provider: "anthropic", store, waits: false, usable: () => true }),
    ).toBeUndefined();
  });

  it("gives way to no later entry, also at its limit, for a provider whose terms allow no move between accounts", () => {
    expect(
      entryHoldOf({
        entries: [entry("a"), entry("b")],
        provider: "fixture-no-rotation",
        store: storeWith({ a: atLimit }),
        waits: false,
        usable: () => true,
      }),
    ).toEqual({ first: entry("a"), entry: entry("a") });
  });

  it("stops a request none served, except at its limit, without showing the account", () => {
    const pool = (limited: boolean) => ({
      namedEntry: { model: MODEL, profileId: "anthropic:secret-name" },
      entryAtLimit: () => limited,
    });
    const stop = namedEntryStop(pool(false), "claude-opus-5-5");
    expect(stop).toMatchObject({ status: 403, message: expect.stringContaining(`The routing entry for ${MODEL}`) });
    expect(stop?.message).not.toContain("secret-name");
    expect(stop?.message).not.toContain("Try again in a moment");
    expect(namedEntryStop(pool(false), "claude-opus-5-5", { routerUnreachable: true })?.message).toContain(
      "it is behind a router that can't be reached. Nothing was sent. Try again in a moment",
    );
    expect(namedEntryStop(pool(true), "claude-opus-5-5")).toBeUndefined();
    expect(namedEntryStop({}, "claude-opus-5-5")).toBeUndefined();
  });

  it("is said to be unusable for what keeps it from serving", () => {
    const store = {
      ...storeWith({ failed: { cooldownUntil: Date.now() + HOUR } }),
      profiles: Object.fromEntries(
        ["off", "failed", "outside", "fine"].map((id) => [id, { type: "api_key", provider: "anthropic", key: "k" }]), // secret-scan-ok: a test fixture
      ),
      operatorDisabled: { off: { setAt: 1 } },
    } as unknown as AuthProfileStore;
    const why = (profileId: string) =>
      entryProblemOf({ store, profileId, listed: ["off", "failed", "fine"], modelId: "claude-opus-5-5" });
    expect(why("gone").why).toBe("is not connected in Arc");
    expect(why("off").why).toBe("is switched off");
    expect(why("outside").why).toBe("is not one this chat's account pool can use");
    expect(why("failed")).toEqual({ why: "is resting after a failure", mayPass: true });
  });
});

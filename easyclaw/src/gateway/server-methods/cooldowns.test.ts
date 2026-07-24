import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { type CooldownEvent, setCooldownEventSink } from "../../agents/cooldown/events.js";
import { cooldownsHandlers } from "./cooldowns.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  clearProfileUsageCooldown: vi.fn(async () => {}),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../../agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/usage.js")>()),
  clearProfileUsageCooldown: mocks.clearProfileUsageCooldown,
}));

const FUTURE = Date.now() + 5 * 60 * 60_000;
const PAST = Date.now() - 60_000;

function makeStore(usageStats: AuthProfileStore["usageStats"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" },
      "anthropic:work": {
        type: "api_key",
        provider: "anthropic",
        key: "k2",
        metadata: { displayName: "Work Claude" },
      },
      "openai:default": { type: "api_key", provider: "openai", key: "o" },
    },
    usageStats,
  };
}

type Result = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(
  method: "cooldowns.list" | "cooldowns.clear",
  params: Record<string, unknown>,
): Promise<Result> {
  let result: Result | null = null;
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    result = { ok, payload, error };
  };
  const handler = cooldownsHandlers[method];
  await handler({ params, respond } as unknown as Parameters<typeof handler>[0]);
  if (!result) throw new Error("handler did not respond");
  return result;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clearProfileUsageCooldown.mockResolvedValue(undefined);
});

afterEach(() => setCooldownEventSink(null));

describe("cooldowns RPC handlers (per-account)", () => {
  it("cooldowns.list returns active per-account cooldowns, filtering expired", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:work": { usageCooldownUntil: FUTURE, usageCooldownReason: "weekly-limit" },
        "openai:default": { usageCooldownUntil: PAST, usageCooldownReason: "rate-limit-burst" },
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{ profileId: string; provider: string; label: string; reason: string }>;
    };
    expect(cooldowns).toEqual([
      {
        profileId: "anthropic:work",
        provider: "anthropic",
        label: "Work Claude",
        until: FUTURE,
        reason: "weekly-limit",
      },
    ]);
  });

  it("cooldowns.list sorts by soonest expiry and defaults a missing reason", async () => {
    const later = Date.now() + 6 * 60 * 60_000;
    const sooner = Date.now() + 2 * 60 * 60_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:work": { usageCooldownUntil: later, usageCooldownReason: "weekly-limit" },
        "openai:default": { usageCooldownUntil: sooner }, // no reason recorded
      }),
    );
    const res = await invoke("cooldowns.list", {});
    expect(res.ok).toBe(true);
    const { cooldowns } = res.payload as {
      cooldowns: Array<{ profileId: string; until: number; reason: string }>;
    };
    // Soonest-to-expire first.
    expect(cooldowns.map((c) => c.profileId)).toEqual(["openai:default", "anthropic:work"]);
    // Missing usageCooldownReason falls back to a generic label.
    expect(cooldowns[0].reason).toBe("rate-limit");
    expect(cooldowns[1].reason).toBe("weekly-limit");
  });

  it("cooldowns.clear lifts one account by profileId", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({ "anthropic:work": { usageCooldownUntil: FUTURE } }),
    );
    const res = await invoke("cooldowns.clear", { profileId: "anthropic:work" });
    expect(res.ok).toBe(true);
    expect(mocks.clearProfileUsageCooldown).toHaveBeenCalledTimes(1);
    expect(mocks.clearProfileUsageCooldown).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "anthropic:work" }),
    );
    expect((res.payload as { cleared: string[] }).cleared).toEqual(["anthropic:work"]);
  });

  it("cooldowns.clear lifts every account of a provider", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({
        "anthropic:default": { usageCooldownUntil: FUTURE },
        "anthropic:work": { usageCooldownUntil: FUTURE },
        "openai:default": { usageCooldownUntil: FUTURE },
      }),
    );
    const res = await invoke("cooldowns.clear", { provider: "anthropic" });
    expect(res.ok).toBe(true);
    const cleared = (res.payload as { cleared: string[] }).cleared;
    expect(cleared.sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(mocks.clearProfileUsageCooldown).toHaveBeenCalledTimes(2);
  });

  it("cooldowns.clear emits a per-account `cleared` event for each cleared account", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue(
      makeStore({ "anthropic:work": { usageCooldownUntil: FUTURE } }),
    );
    const fired: CooldownEvent[] = [];
    setCooldownEventSink((e) => fired.push(e));
    await invoke("cooldowns.clear", { profileId: "anthropic:work" });
    expect(fired).toEqual([
      { type: "cleared", profileId: "anthropic:work", provider: "anthropic" },
    ]);
  });

  it("cooldowns.clear rejects when neither profileId nor provider is given", async () => {
    const res = await invoke("cooldowns.clear", {});
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(mocks.clearProfileUsageCooldown).not.toHaveBeenCalled();
  });
});

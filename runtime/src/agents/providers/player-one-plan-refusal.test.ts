import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_PLAN_MODEL_REFUSED_CODE,
  PLAYER_ONE_PLAN_REST_REASON,
  PLAYER_ONE_PLAN_USED_UP_CODE,
} from "../../canon/player-one-plans.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { classifyFailoverReason } from "../pi-embedded-helpers.js";
import { isPlayerOnePlanUsedUpError } from "../player-one-plan-used-up.js";
import {
  BUSY_RETRY_DELAY_MS,
  createPlayerOnePlanRefusalHandler,
  MAX_BUSY_RETRIES,
  notePlayerOnePlanAccountServed,
  notePlayerOnePlanTurnServed,
  playerOnePlanRefusalTesting,
  readPlayerOnePlanRefusal,
  reloadPlayerOnePlanAccount,
  type PlayerOnePlanRefusalDeps,
} from "./player-one-plan-refusal.js";
import type { PlayerOnePlanCheckResult } from "./player-one-plans.js";

// A3: what the run loop does with a refusal of a Player One AI plan account's key. The provider's own reading is a
// double here (its wire is pinned in extensions/player-one-provider/refusal.test.ts); these cases pin who it applies
// to, how the error text reaches it, and the one-check-per-refusal rule.

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const PLAN = "player-one-provider:plan-trial";
const MODEL = "claude-haiku-5-5";

const FORBIDDEN_403 =
  '403: {"message":"API key is not allowed to use model \\"claude-haiku-5-5\\".","type":"permission_error","code":"insufficient_quota"}';

function okResult(account: "connected" | "removed" | "no-key" = "connected"): PlayerOnePlanCheckResult {
  return {
    status: "ok",
    plans: [
      { id: "trial", name: "Free trial", displayName: "Player One AI", status: "active", profileId: PLAN, account },
    ],
    added: [],
    removed: [],
    rotated: [],
  };
}

describe("reading a plan account's refusal", () => {
  const read = vi.fn();

  beforeEach(() => {
    read.mockReset();
  });

  it("hands the provider the status and the body pi-ai wrote, in each of its shapes", () => {
    read.mockReturnValue({ kind: "recheck", cause: "model-refused" });
    for (const [text, status, body] of [
      [FORBIDDEN_403, 403, FORBIDDEN_403.slice(5)],
      [
        '403 {"type":"error","error":{"type":"permission_error"}}',
        403,
        '{"type":"error","error":{"type":"permission_error"}}',
      ],
      ['OpenAI API error (401): {"error":"unauthorized"}', 401, '{"error":"unauthorized"}'],
    ] as const) {
      read.mockClear();
      expect(
        readPlayerOnePlanRefusal({ provider: "player-one-provider", profileId: PLAN, errorText: text, now: NOW, read }),
      ).toEqual({ kind: "recheck", cause: "model-refused" });
      expect(read.mock.calls[0]?.[0]).toMatchObject({
        provider: "player-one-provider",
        context: { provider: "player-one-provider", status, body, now: NOW },
      });
    }
  });

  it("maps the provider's readings onto used up, busy and recheck, and anything else onto nothing", () => {
    const at = (limit: unknown) => {
      read.mockReturnValue(limit);
      return readPlayerOnePlanRefusal({
        provider: "player-one-provider",
        profileId: PLAN,
        errorText: "429: {}",
        now: NOW,
        read,
      });
    };
    expect(at({ kind: "account", until: NOW + 1, reason: "plan-limit" })).toEqual({ kind: "used-up", until: NOW + 1 });
    expect(at({ kind: "throttle" })).toEqual({ kind: "busy" });
    expect(at({ kind: "recheck", cause: "key-refused" })).toEqual({ kind: "recheck", cause: "key-refused" });
    expect(at({ kind: "unstated" })).toBeUndefined();
    expect(at(undefined)).toBeUndefined();
  });

  it("acts only for a plan account: a pasted key, a customer's router and every other provider keep today's handling", () => {
    read.mockReturnValue({ kind: "recheck", cause: "model-refused" });
    for (const [provider, profileId] of [
      ["player-one-provider", "player-one-provider:default"],
      ["cliproxy", "cliproxy:default"],
      ["cliproxy", PLAN],
      ["anthropic", "anthropic:work"],
      ["player-one-provider", undefined],
    ] as const) {
      expect(
        readPlayerOnePlanRefusal({ provider, profileId, errorText: FORBIDDEN_403, now: NOW, read }),
      ).toBeUndefined();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves another provider's permission_error to the generic matcher, which still calls it auth_permanent", () => {
    const anthropicRefusal =
      '403 {"type":"error","error":{"type":"permission_error","message":"Your key lacks access."}}';
    expect(
      readPlayerOnePlanRefusal({
        provider: "anthropic",
        profileId: "anthropic:work",
        errorText: anthropicRefusal,
        now: NOW,
        read,
      }),
    ).toBeUndefined();
    expect(classifyFailoverReason(anthropicRefusal)).toBe("auth_permanent");
  });

  it("reads nothing from text with no status, and survives a reader that throws", () => {
    expect(
      readPlayerOnePlanRefusal({
        provider: "player-one-provider",
        profileId: PLAN,
        errorText: "socket hang up",
        now: NOW,
        read,
      }),
    ).toBeUndefined();
    read.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(
      readPlayerOnePlanRefusal({
        provider: "player-one-provider",
        profileId: PLAN,
        errorText: FORBIDDEN_403,
        now: NOW,
        read,
      }),
    ).toBeUndefined();
  });

  it("names the used-up rest as the provider's reader does (extensions/player-one-provider/refusal.ts)", () => {
    expect(PLAYER_ONE_PLAN_REST_REASON).toBe("plan-limit");
  });
});

describe("one plan check per refusal", () => {
  let deps: PlayerOnePlanRefusalDeps & {
    runCheck: ReturnType<typeof vi.fn>;
    rest: ReturnType<typeof vi.fn>;
    buyUrl: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    playerOnePlanRefusalTesting.reset();
    deps = {
      runCheck: vi.fn(async () => okResult()),
      rest: vi.fn(async () => {}),
      buyUrl: vi.fn(() => "https://1p.dev/buy"),
    };
  });

  afterEach(() => {
    playerOnePlanRefusalTesting.reset();
  });

  const refused = { kind: "recheck", cause: "model-refused" } as const;
  const keyRefused = { kind: "recheck", cause: "key-refused" } as const;

  it("checks the plan once through the shared runner, then retries the turn once", async () => {
    const handler = createPlayerOnePlanRefusalHandler(deps);
    expect(await handler.onRefusal({ refusal: refused, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "retry-after-check",
    });
    expect(deps.runCheck).toHaveBeenCalledTimes(1);
    expect(deps.runCheck).toHaveBeenCalledWith({ trigger: "provider-refusal" });
  });

  it("does not check again on a second refusal in a row, and ends it as model not allowed, never reconnect", async () => {
    const handler = createPlayerOnePlanRefusalHandler(deps);
    await handler.onRefusal({ refusal: refused, profileId: PLAN, model: MODEL, now: NOW });
    const again = await handler.onRefusal({ refusal: refused, profileId: PLAN, model: MODEL, now: NOW });
    expect(deps.runCheck).toHaveBeenCalledTimes(1);
    expect(again.action).toBe("fail");
    const error = again.action === "fail" ? again.error : undefined;
    expect(error).toMatchObject({ reason: "model_unavailable_on_account", code: PLAYER_ONE_PLAN_MODEL_REFUSED_CODE });
    expect(error?.message).not.toContain(MODEL);
    expect(deps.rest).not.toHaveBeenCalled();
  });

  it("keeps the streak across runs: the next turn's refusal does not check either, until the account serves", async () => {
    await createPlayerOnePlanRefusalHandler(deps).onRefusal({
      refusal: refused,
      profileId: PLAN,
      model: MODEL,
      now: NOW,
    });
    const nextRun = createPlayerOnePlanRefusalHandler(deps);
    expect((await nextRun.onRefusal({ refusal: refused, profileId: PLAN, model: MODEL, now: NOW })).action).toBe(
      "fail",
    );
    expect(deps.runCheck).toHaveBeenCalledTimes(1);

    notePlayerOnePlanAccountServed(PLAN);
    const afterServed = createPlayerOnePlanRefusalHandler(deps);
    expect(await afterServed.onRefusal({ refusal: refused, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "retry-after-check",
    });
    expect(deps.runCheck).toHaveBeenCalledTimes(2);
  });

  it("checks once on a refused key; a second refused key in a row goes to the usual handling unchecked", async () => {
    const handler = createPlayerOnePlanRefusalHandler(deps);
    expect(await handler.onRefusal({ refusal: keyRefused, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "retry-after-check",
    });
    expect(await handler.onRefusal({ refusal: keyRefused, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "usual",
    });
    expect(deps.runCheck).toHaveBeenCalledTimes(1);
  });

  it("does not retry when an authoritative check took a 401'd plan away: fails cleanly as inactive without benching", async () => {
    for (const result of [
      { status: "none", plans: [], added: [], removed: ["trial"], rotated: [] } as PlayerOnePlanCheckResult,
      okResult("removed"),
    ]) {
      playerOnePlanRefusalTesting.reset();
      deps.runCheck.mockResolvedValueOnce(result);
      const step = await createPlayerOnePlanRefusalHandler(deps).onRefusal({
        refusal: keyRefused,
        profileId: PLAN,
        model: MODEL,
        now: NOW,
      });
      expect(step.action).toBe("fail");
      const error = step.action === "fail" ? step.error : undefined;
      expect(error).toMatchObject({
        reason: "model_unavailable_on_account",
        status: 401,
        message: "Your Player One AI plan is no longer active.",
      });
    }
  });

  it("leaves a 401 to the usual handling when the plan check could not reach the platform", async () => {
    deps.runCheck.mockResolvedValue({ status: "unreachable", plans: [], added: [], removed: [], rotated: [] });
    const handler = createPlayerOnePlanRefusalHandler(deps);
    expect(await handler.onRefusal({ refusal: keyRefused, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "usual",
    });
  });

  it("does not retry a refused model when the platform cannot be reached or the plan has no account, and says model not allowed", async () => {
    for (const result of [
      { status: "unreachable", plans: [], added: [], removed: [], rotated: [] } as PlayerOnePlanCheckResult,
      okResult("removed"),
      { status: "no-source" } as PlayerOnePlanCheckResult,
    ]) {
      playerOnePlanRefusalTesting.reset();
      deps.runCheck.mockResolvedValueOnce(result);
      const step = await createPlayerOnePlanRefusalHandler(deps).onRefusal({
        refusal: refused,
        profileId: PLAN,
        model: MODEL,
        now: NOW,
      });
      expect(step).toMatchObject({ action: "fail", error: { reason: "model_unavailable_on_account" } });
    }
  });

  it("rests a used-up plan until its reset and ends the turn with the used-up card, checking nothing", async () => {
    const handler = createPlayerOnePlanRefusalHandler(deps);
    const step = await handler.onRefusal({
      refusal: { kind: "used-up", until: NOW + 3_600_000 },
      profileId: PLAN,
      model: MODEL,
      now: NOW,
    });
    expect(deps.rest).toHaveBeenCalledWith(PLAN, NOW + 3_600_000);
    expect(deps.runCheck).not.toHaveBeenCalled();
    expect(step.action).toBe("fail");
    const error = step.action === "fail" ? step.error : undefined;
    expect(isPlayerOnePlanUsedUpError(error)).toBe(true);
    expect(error).toMatchObject({
      code: PLAYER_ONE_PLAN_USED_UP_CODE,
      retryAfterMs: 3_600_000,
      buyUrl: "https://1p.dev/buy",
    });
  });

  it("carries paid tier onto the used-up error when the plan is paid", async () => {
    const handler = createPlayerOnePlanRefusalHandler({ ...deps, tier: () => "paid" });
    const step = await handler.onRefusal({
      refusal: { kind: "used-up", until: NOW + 3_600_000 },
      profileId: PLAN,
      model: MODEL,
      now: NOW,
    });
    expect(step.action).toBe("fail");
    const error = step.action === "fail" ? step.error : undefined;
    expect(isPlayerOnePlanUsedUpError(error)).toBe(true);
    expect(error).toMatchObject({
      code: PLAYER_ONE_PLAN_USED_UP_CODE,
      buyUrl: "https://1p.dev/buy",
      tier: "paid",
      message: "Your Player One plan allowance is used up.",
    });
  });

  it("retries a busy key after a second, a bounded number of times, then leaves it to the usual handling", async () => {
    const handler = createPlayerOnePlanRefusalHandler(deps);
    for (let i = 0; i < MAX_BUSY_RETRIES; i += 1) {
      expect(await handler.onRefusal({ refusal: { kind: "busy" }, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
        action: "retry",
        delayMs: BUSY_RETRY_DELAY_MS,
      });
    }
    expect(await handler.onRefusal({ refusal: { kind: "busy" }, profileId: PLAN, model: MODEL, now: NOW })).toEqual({
      action: "usual",
    });
    expect(deps.runCheck).not.toHaveBeenCalled();
    expect(deps.rest).not.toHaveBeenCalled();
  });
});

describe("after a turn is served", () => {
  beforeEach(() => {
    playerOnePlanRefusalTesting.reset();
  });

  it("ends a plan account's streak and asks for the running-low notice; any other account is left alone", async () => {
    const deps = {
      runCheck: vi.fn(async () => okResult()),
      rest: vi.fn(async () => {}),
      buyUrl: vi.fn(() => undefined),
    };
    const refused = { kind: "recheck", cause: "model-refused" } as const;
    await createPlayerOnePlanRefusalHandler(deps).onRefusal({
      refusal: refused,
      profileId: PLAN,
      model: MODEL,
      now: NOW,
    });
    const notify = vi.fn();

    notePlayerOnePlanTurnServed({ profileId: "anthropic:work", sessionKey: "s" }, notify);
    notePlayerOnePlanTurnServed({ profileId: "player-one-provider:default", sessionKey: "s" }, notify);
    expect(notify).not.toHaveBeenCalled();

    notePlayerOnePlanTurnServed({ profileId: PLAN, sessionKey: "s" }, notify);
    expect(notify).toHaveBeenCalledWith({ sessionKey: "s", profileId: PLAN });
    await createPlayerOnePlanRefusalHandler(deps).onRefusal({
      refusal: refused,
      profileId: PLAN,
      model: MODEL,
      now: NOW,
    });
    expect(deps.runCheck).toHaveBeenCalledTimes(2);
  });

  it("reloads the plan account as the check wrote it, and says when the check removed it", () => {
    const before = { type: "api_key", provider: "player-one-provider" };
    const store = { version: 1, profiles: { [PLAN]: before } };
    const written = {
      type: "api_key",
      provider: "player-one-provider",
      keyRef: { source: "vault", provider: "player-one", id: "item-2" },
    };
    const load = vi.fn(() => ({ version: 1, profiles: { [PLAN]: written } }) as unknown as AuthProfileStore);
    expect(reloadPlayerOnePlanAccount(store as unknown as AuthProfileStore, undefined, PLAN, load)).toBe(true);
    expect(store.profiles[PLAN]).toBe(written);
    const gone = vi.fn(() => ({ version: 1, profiles: {} }) as unknown as AuthProfileStore);
    expect(reloadPlayerOnePlanAccount(store as unknown as AuthProfileStore, undefined, PLAN, gone)).toBe(false);
  });
});

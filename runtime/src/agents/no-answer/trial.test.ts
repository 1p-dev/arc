import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PLAN_REST_REASON,
  PLAYER_ONE_PLAN_USED_UP_CODE,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanProfileId,
} from "../../canon/player-one-plans.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { applyModelCooldownUpdate } from "../auth-profiles/model-cooldowns.js";
import { resolveAuthStorePath } from "../auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats } from "../auth-profiles/types.js";
import {
  createProviderAccountFailureReporter,
  providerAccountFailureTesting,
} from "../cooldown/provider-account-failure.js";
import {
  createModelFallbackFailureError,
  modelUsageLimitTurnText,
  serializeOwnersModelFailure,
} from "../model-fallback-failure.js";
import type { FallbackAttempt } from "../model-fallback.types.js";
import { PlayerOnePlanUsedUpError } from "../player-one-plan-used-up.js";
import { UNREADABLE_ACCOUNT_POOL_ID } from "../routing/pools-store.js";
import { REMOVED_ACCOUNT_ERROR_CODE, REMOVED_ROUTE_ACCOUNT_ERROR_CODE } from "../routing/removed-account-refusal.js";
import { describeNoAnswer } from "./index.js";
import { describeRefusedTurn } from "./refused-turn.js";
import { forgetTurnActed, noteTurnRunStarts } from "./turn-acted.js";

const NOW = Date.UTC(2026, 11, 25, 15, 30, 0);
const MONDAY_RESET = Date.UTC(2026, 11, 28, 7, 0, 0);
const TRIAL_PROFILE = playerOnePlanProfileId("free-trial", "free-trial");
const PAID_PROFILE = playerOnePlanProfileId("paid-1", "paid");
const ASKED = { provider: PLAYER_ONE_TRIAL_PROVIDER_ID, model: PLAYER_ONE_AI_MODEL_ID };

function trialStore(usageStats?: ProfileUsageStats, extra?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [TRIAL_PROFILE]: {
        type: "api_key",
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        key: "sk-trial-fixture", // secret-scan-ok: inert fixture
        metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
      },
      ...extra?.profiles,
    },
    ...(usageStats ? { usageStats: { [TRIAL_PROFILE]: usageStats } } : {}),
    ...extra,
  };
}

afterEach(() => {
  providerAccountFailureTesting.setDepsForTest(null);
  forgetTurnActed("run-trial-turn-1");
});

/** Feed a real wire refusal through the production failure reporter so the store holds what the runtime really writes. */
async function recordRealTrialRefusal(store: AuthProfileStore, error: Error & { status?: number; code?: string }) {
  providerAccountFailureTesting.setDepsForTest({
    recordProfileModelCooldown: async (params) => {
      const next = applyModelCooldownUpdate(params.store.usageStats?.[params.profileId], {
        modelId: params.modelId,
        until: params.until,
        untilGiven: params.untilGiven,
        reason: params.reason,
        traceId: params.traceId,
        upstreamError: params.upstreamError,
        now: params.now ?? NOW,
      });
      if (next) {
        params.store.usageStats = { ...params.store.usageStats, [params.profileId]: next };
      }
    },
    markProfileUsageCooldown: async (params) => {
      params.store.usageStats = {
        ...params.store.usageStats,
        [params.profileId]: {
          ...params.store.usageStats?.[params.profileId],
          usageCooldownUntil: params.until,
          usageCooldownReason: params.reason,
        },
      };
    },
    markAuthProfileFailure: async (params) => {
      params.store.usageStats = {
        ...params.store.usageStats,
        [params.profileId]: {
          ...params.store.usageStats?.[params.profileId],
          cooldownUntil: NOW + 60_000,
          failureCounts: { [params.reason]: 1 },
        },
      };
    },
    markProfileProbeFloor: async () => {},
    noteGenuineProviderRateLimitAsync: async () => {},
  });
  const reporter = createProviderAccountFailureReporter({
    provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
    profileId: TRIAL_PROFILE,
    modelId: PLAYER_ONE_AI_MODEL_ID,
    store,
    now: () => NOW,
  });
  return await reporter.report(error);
}

function askNoAnswer(
  store: AuthProfileStore,
  attempt: Partial<FallbackAttempt>,
  over: Partial<Parameters<typeof describeNoAnswer>[0]> = {},
) {
  return describeNoAnswer({
    cfg: undefined,
    store,
    asked: ASKED,
    attempts: [
      {
        provider: ASKED.provider,
        model: ASKED.model,
        error: "429 usage limit reached",
        reason: "rate_limit",
        ...attempt,
      },
    ],
    failedProfileId: TRIAL_PROFILE,
    chatProfileId: TRIAL_PROFILE,
    carries: () => true,
    context: { outside: false, unattended: false },
    sandboxed: false,
    mayHaveActed: false,
    ownMessage: true,
    now: NOW,
    ...over,
  });
}

describe("free-trial busy vs can't-tell no-answer cards", () => {
  it("classifies a real upstream limit with a router reset as trial_busy with untilGiven", async () => {
    const store = trialStore();
    const wireError = Object.assign(
      new Error('429 {"error":{"type":"usage_limit_reached","resets_at":"2026-12-28T07:00:00Z"}}'),
      { status: 429 },
    );
    await recordRealTrialRefusal(store, wireError);

    expect(store.usageStats?.[TRIAL_PROFILE]?.modelCooldowns?.[PLAYER_ONE_AI_MODEL_ID]).toMatchObject({
      until: MONDAY_RESET,
      untilGiven: true,
      reason: "usage_limit_reached",
    });

    // Turn 1: refused turn with no fallback produces the busy card and never leaks the route name.
    noteTurnRunStarts("run-trial-turn-1", false);
    const firstTurn = describeRefusedTurn({
      cfg: undefined,
      store,
      provider: ASKED.provider,
      model: ASKED.model,
      error: wireError.message,
      reason: "rate_limit",
      profileId: TRIAL_PROFILE,
      requiresImageInput: false,
      requiresTools: true,
      context: { outside: false, unattended: false },
      sandboxed: false,
      runId: "run-trial-turn-1",
      ownMessage: true,
      now: NOW,
    });
    expect(firstTurn?.card.noAnswer).toEqual({
      accounts: [],
      cause: {
        reason: "trial_busy",
        resetAt: MONDAY_RESET,
        untilGiven: true,
        canConnectOwnAi: true,
      },
      mayHaveActed: false,
      ownMessage: true,
    });
    expect(firstTurn?.card.title).toBe("Your free Player One AI is busy right now");
    expect(firstTurn?.card.message).toBe(
      "It isn't used up, and it should be back by 2026-12-28 at 07:00 UTC. You can wait: this costs none of your credit. Or connect your own AI, which ends your free Player One AI.",
    );
    expect(firstTurn?.card.action).toEqual({ label: "Connect your own AI", path: "/admin/accounts" });
    expect(firstTurn?.text).not.toContain("player-one-trial/");

    // Turn 2: skipped on the stored model cooldown produces the same busy card with untilGiven.
    const later = askNoAnswer(store, { reason: "rate_limit", until: MONDAY_RESET });
    expect(later?.card.cause).toEqual({
      reason: "trial_busy",
      resetAt: MONDAY_RESET,
      untilGiven: true,
      canConnectOwnAi: true,
    });
    expect(later?.card.model).toBeUndefined();

    const failure = createModelFallbackFailureError({
      message: "All models failed",
      attempts: [
        {
          provider: ASKED.provider,
          model: ASKED.model,
          error: "cooled",
          reason: "rate_limit",
          until: MONDAY_RESET,
        },
      ],
      noAnswer: later,
    });
    expect(failure.presentation.title).toBe("Your free Player One AI is busy right now");
    expect(failure.presentation.action).toEqual({ label: "Connect your own AI", path: "/admin/accounts" });
    expect(failure.presentation.resetAt).toBe(MONDAY_RESET);
    expect(failure.presentation.noAnswer?.cause?.untilGiven).toBe(true);
  });

  it("omits untilGiven and resetAt when the router gave no reset time", async () => {
    const store = trialStore();
    const wireError = Object.assign(new Error('429 {"error":{"type":"usage_limit_reached"}}'), { status: 429 });
    await recordRealTrialRefusal(store, wireError);

    expect(store.usageStats?.[TRIAL_PROFILE]?.modelCooldowns?.[PLAYER_ONE_AI_MODEL_ID]?.untilGiven).toBeUndefined();

    const described = askNoAnswer(store, { reason: "rate_limit" });
    expect(described?.card.cause).toEqual({ reason: "trial_busy", canConnectOwnAi: true });
    expect(described?.card.cause).not.toHaveProperty("untilGiven");
    expect(described?.card.cause).not.toHaveProperty("resetAt");
    expect(described?.words?.message).toBe(
      "It isn't used up, and it should be back later. You can wait: this costs none of your credit. Or connect your own AI, which ends your free Player One AI.",
    );
  });

  it("classifies real router concurrency throttle and upstream overload as trial_busy without a reset time", () => {
    const store = trialStore();

    const concurrency = askNoAnswer(store, {
      dispatched: true,
      status: 429,
      reason: "overloaded",
      error: '429 {"error":{"type":"rate_limit_error","message":"API key concurrency limit reached"}}',
    });
    expect(concurrency?.card.cause).toEqual({ reason: "trial_busy", canConnectOwnAi: true });

    const overload = askNoAnswer(store, {
      dispatched: true,
      status: 503,
      reason: "overloaded",
      error:
        '503 {"error":{"code":"auth_unavailable","message":"no auth available; last upstream error: server_is_overloaded"}}',
    });
    expect(overload?.card.cause).toEqual({ reason: "trial_busy", canConnectOwnAi: true });
  });

  it("classifies unproven failures (auth_unavailable, timeout, 500, backoff) as trial_unknown", async () => {
    // 1. Bare auth_unavailable 503 stored as a no-limit model cooldown
    const authUnavailableStore = trialStore();
    await recordRealTrialRefusal(
      authUnavailableStore,
      Object.assign(new Error('503 {"error":{"code":"auth_unavailable","message":"no auth available"}}'), {
        status: 503,
      }),
    );
    const authUnavailable = askNoAnswer(authUnavailableStore, { reason: "rate_limit" });
    expect(authUnavailable?.card.cause).toEqual({ reason: "trial_unknown", canConnectOwnAi: true });
    expect(authUnavailable?.words).toEqual({
      title: "Your free Player One AI can't answer right now",
      message: "Try again later, or connect your own AI, which ends your free Player One AI.",
    });

    // 2. Timeout with no cooldown
    const timeout = askNoAnswer(trialStore(), { dispatched: true, reason: "timeout", error: "request timed out" });
    expect(timeout?.card.cause).toEqual({ reason: "trial_unknown", canConnectOwnAi: true });

    // 3. Generic 500 / unknown error with generic failure cooldown
    const genericStore = trialStore({ cooldownUntil: NOW + 60_000, failureCounts: { unknown: 1 } });
    const generic = askNoAnswer(genericStore, { dispatched: true, reason: "unknown", error: "500 internal error" });
    expect(generic?.card.cause).toEqual({ reason: "trial_unknown", canConnectOwnAi: true });
  });

  it("keeps main's Reconnect provider behaviour for a refused trial key (401, auth, session_expired)", async () => {
    // Real 401 refusal recorded through the production failure reporter
    const store401 = trialStore();
    const err401 = Object.assign(new Error("401 Invalid API key"), { status: 401 });
    await recordRealTrialRefusal(store401, err401);

    const described401 = askNoAnswer(store401, {
      dispatched: true,
      status: 401,
      reason: "auth",
      error: err401.message,
    });
    expect(described401).toBeUndefined();

    // Without a trial noAnswer card, createModelFallbackFailureError keeps main's Reconnect provider path.
    const failure = createModelFallbackFailureError({
      message: err401.message,
      attempts: [{ provider: ASKED.provider, model: ASKED.model, error: err401.message, reason: "auth", status: 401 }],
      noAnswer: described401,
    });
    expect(failure.presentation.noAnswer).toBeUndefined();
    expect(failure.presentation.action).toEqual({ label: "Reconnect provider", path: "/admin/accounts" });

    // Refused attempt reasons (auth, auth_permanent, session_expired) or 401 status never turn into trial_unknown.
    expect(askNoAnswer(trialStore(), { dispatched: true, reason: "auth", error: "unauthorized" })).toBeUndefined();
    expect(
      askNoAnswer(trialStore(), { dispatched: true, reason: "auth_permanent", error: "revoked key" }),
    ).toBeUndefined();
    expect(
      askNoAnswer(trialStore(), { dispatched: true, reason: "session_expired", error: "session expired" }),
    ).toBeUndefined();
    expect(
      askNoAnswer(trialStore(), { dispatched: true, status: 401, reason: "unknown", error: "401 unauthorized" }),
    ).toBeUndefined();

    // Stored active auth disable on the trial account also returns undefined.
    const storedAuthStore = trialStore({
      disabledReason: "auth_permanent",
      disabledUntil: NOW + 60 * 60 * 1_000,
    });
    expect(askNoAnswer(storedAuthStore, { reason: "unknown", error: "skipped" })).toBeUndefined();
  });

  it("includes the mayHaveActed note in channel text for both trial_busy and trial_unknown", async () => {
    const store = trialStore();
    await recordRealTrialRefusal(
      store,
      Object.assign(new Error('429 {"error":{"type":"usage_limit_reached","resets_at":"2026-12-28T07:00:00Z"}}'), {
        status: 429,
      }),
    );

    const busyActed = askNoAnswer(store, { reason: "rate_limit" }, { mayHaveActed: true });
    expect(busyActed?.words?.message).toContain("Check what's already done before you try again.");

    const unknownActed = askNoAnswer(
      trialStore(),
      { dispatched: true, reason: "timeout", error: "request timed out" },
      { mayHaveActed: true },
    );
    expect(unknownActed?.words?.message).toContain("Check what's already done before you try again.");
  });

  it("never classifies a used-up trial as busy or can't-tell, leaving ownership to the used-up card", () => {
    const restingUsedUp = trialStore({
      usageCooldownUntil: MONDAY_RESET,
      usageCooldownReason: PLAYER_ONE_PLAN_REST_REASON,
    });
    expect(askNoAnswer(restingUsedUp, { reason: "rate_limit" })).toBeUndefined();

    const codeUsedUp = askNoAnswer(trialStore(), {
      dispatched: true,
      reason: "rate_limit",
      code: PLAYER_ONE_PLAN_USED_UP_CODE,
      error: "Your free Player One AI is used up.",
    });
    expect(codeUsedUp).toBeUndefined();

    const usedUpErr = new PlayerOnePlanUsedUpError({
      model: PLAYER_ONE_AI_MODEL_ID,
      profileId: TRIAL_PROFILE,
      until: MONDAY_RESET,
      now: NOW,
      tier: "free-trial",
    });
    const failure = createModelFallbackFailureError({
      message: usedUpErr.message,
      attempts: [{ provider: ASKED.provider, model: ASKED.model, error: usedUpErr.message, reason: "rate_limit" }],
      lastError: usedUpErr,
    });
    expect(failure.presentation.title).toBe("Your free Player One AI is used up");
    expect(failure.presentation.noAnswer).toBeUndefined();
  });

  // Without the trial add-on the account reads as not installed before its owner setting is looked at.
  it.skipIf(!isOptionalAddonPresent("player-one-trial"))(
    "leaves owner-disabled trials and paid Player One plans off trial_busy/trial_unknown",
    () => {
      const disabledStore = trialStore(undefined, {
        operatorDisabled: { [TRIAL_PROFILE]: { setAt: NOW - 1000 } },
      });
      expect(askNoAnswer(disabledStore, { reason: "no_usable_account" })).toBeUndefined();

      const paidStore: AuthProfileStore = {
        version: 1,
        profiles: {
          [PAID_PROFILE]: {
            type: "api_key",
            provider: "player-one-provider",
            key: "sk-paid-fixture", // secret-scan-ok: inert fixture
            metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "paid-1" },
          },
        },
      };
      expect(
        askNoAnswer(
          paidStore,
          { provider: "player-one-provider", model: "claude-4", dispatched: true, reason: "rate_limit" },
          { asked: { provider: "player-one-provider", model: "claude-4" }, failedProfileId: PAID_PROFILE },
        ),
      ).toBeUndefined();
    },
  );

  it("never sends non-owners (outside contacts, sandboxed visitors, scheduled jobs) to Accounts", async () => {
    const store = trialStore();
    await recordRealTrialRefusal(
      store,
      Object.assign(new Error('429 {"error":{"type":"usage_limit_reached","resets_at":"2026-12-28T07:00:00Z"}}'), {
        status: 429,
      }),
    );

    // Outside contact: no noAnswer card at all (contact-failure keeps neutral text).
    expect(
      askNoAnswer(
        store,
        { reason: "rate_limit" },
        { context: { outside: true, unattended: false }, ownMessage: false },
      ),
    ).toBeUndefined();

    // Sandboxed agent's visitor: no canConnectOwnAi, no Accounts sentence or action.
    const sandboxed = askNoAnswer(store, { reason: "rate_limit" }, { sandboxed: true, ownMessage: true });
    expect(sandboxed?.card.cause).toEqual({ reason: "trial_busy", resetAt: MONDAY_RESET, untilGiven: true });
    expect(sandboxed?.card.cause).not.toHaveProperty("canConnectOwnAi");
    expect(sandboxed?.words?.message).not.toContain("connect your own AI");

    // Scheduled job (unattended): no canConnectOwnAi, no Accounts sentence or link.
    const job = askNoAnswer(
      store,
      { reason: "rate_limit" },
      { context: { outside: false, unattended: true }, ownMessage: false },
    );
    expect(job?.card.cause).toEqual({ reason: "trial_busy", resetAt: MONDAY_RESET, untilGiven: true });
    expect(job?.card.cause).not.toHaveProperty("canConnectOwnAi");
    expect(job?.words?.message).not.toContain("connect your own AI");

    // Owner's private card on an outside turn: only the owner sees it, so canConnectOwnAi stands.
    const ownerCard = askNoAnswer(
      store,
      { reason: "rate_limit" },
      { context: { outside: true, unattended: false }, forOwnerOf: "outside_turn", ownMessage: false },
    );
    expect(ownerCard?.card.cause?.canConnectOwnAi).toBe(true);
  });

  it("never emits the raw model-usage-limit route text for the free trial", () => {
    expect(
      modelUsageLimitTurnText({
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        resetAtMs: MONDAY_RESET,
        now: NOW,
      }),
    ).toBeUndefined();
  });

  describe("removed free trial on a hand-picked Player One AI chat", () => {
    const emptyStore: AuthProfileStore = { version: 1, profiles: {} };

    const shownText = (p: ReturnType<typeof createModelFallbackFailureError>["presentation"]) =>
      [p.title, p.message, p.why, p.remedy, p.action.label].join(" ");

    it("says the free trial has ended for a model-only pick, with no credentials rejected or Reconnect", () => {
      const attempt: FallbackAttempt = {
        provider: ASKED.provider,
        model: ASKED.model,
        error: 'No API key found for provider "player-one-trial".',
        reason: "auth",
        status: 401,
      };
      const described = askNoAnswer(emptyStore, attempt, {
        failedProfileId: undefined,
        chatProfileId: undefined,
      });
      expect(described?.card.cause).toEqual({ reason: "trial_ended", canConnectOwnAi: true });
      expect(described?.words).toEqual({
        title: "The free Player One AI has ended",
        message: "It's no longer on this Arc. Choose another model, or connect your own AI.",
      });

      const failure = createModelFallbackFailureError({
        message: "All models failed",
        attempts: [attempt],
        noAnswer: described,
      });
      expect(failure.presentation.title).toBe("The free Player One AI has ended");
      expect(failure.presentation.message).toBe(
        "It's no longer on this Arc. Choose another model, or connect your own AI.",
      );
      expect(failure.presentation.action).toEqual({ label: "Connect your own AI", path: "/admin/accounts" });
      expect(shownText(failure.presentation)).not.toMatch(/credentials rejected|Reconnect/i);
    });

    it("catches a pick that also named the removed trial account (REMOVED_ACCOUNT_ERROR_CODE and route code)", () => {
      for (const code of [REMOVED_ACCOUNT_ERROR_CODE, REMOVED_ROUTE_ACCOUNT_ERROR_CODE]) {
        const attempt: FallbackAttempt = {
          provider: ASKED.provider,
          model: ASKED.model,
          error: "The account pinned for this chat was removed.",
          reason: "no_usable_account",
          code,
        };
        const described = askNoAnswer(emptyStore, attempt);
        expect(described?.card.cause).toEqual({ reason: "trial_ended", canConnectOwnAi: true });
        expect(described?.words?.title).toBe("The free Player One AI has ended");

        const failure = createModelFallbackFailureError({
          message: "All models failed",
          attempts: [attempt],
          noAnswer: described,
        });
        expect(failure.presentation.title).toBe("The free Player One AI has ended");
        expect(failure.presentation.message).toBe(
          "It's no longer on this Arc. Choose another model, or connect your own AI.",
        );
        expect(shownText(failure.presentation)).not.toMatch(/credentials rejected|Reconnect/i);
      }
    });

    it("omits Accounts wording and Reconnect on unattended jobs, sandboxed chats, and outside turns", () => {
      const attempt: FallbackAttempt = {
        provider: ASKED.provider,
        model: ASKED.model,
        error: 'No API key found for provider "player-one-trial".',
        reason: "auth",
        status: 401,
      };
      const job = askNoAnswer(emptyStore, attempt, {
        context: { outside: false, unattended: true },
        ownMessage: false,
      });
      expect(job?.card.cause).toEqual({ reason: "trial_ended" });
      expect(job?.words).toEqual({
        title: "The free Player One AI has ended",
        message: "It's no longer on this Arc. Choose another model.",
      });
      const jobFailure = createModelFallbackFailureError({
        message: "All models failed",
        attempts: [attempt],
        noAnswer: job,
        unattended: true,
      });
      expect(jobFailure.presentation.action).toEqual({ label: "Back to the chat", path: "/" });
      expect(shownText(jobFailure.presentation)).not.toMatch(/Reconnect|credentials rejected/i);

      // Outside contact: neutral title + "Try again later." with no button; owner card keeps full trial_ended copy.
      expect(
        askNoAnswer(emptyStore, attempt, { context: { outside: true, unattended: false }, ownMessage: false }),
      ).toBeUndefined();
      const ownersCard = askNoAnswer(emptyStore, attempt, {
        context: { outside: true, unattended: false },
        forOwnerOf: "outside_turn",
        ownMessage: false,
      });
      const outsideFailure = createModelFallbackFailureError({
        message: "All models failed",
        attempts: [attempt],
        poolHint: { outside: true },
        ownersNoAnswer: ownersCard,
      });
      expect(outsideFailure.presentation.title).toBe("This model isn't available right now");
      expect(outsideFailure.presentation.message).toBe("Try again later.");
      expect(outsideFailure.presentation.action).toEqual({ label: "Back to the chat", path: "/" });
      expect(outsideFailure.presentation.noAnswer).toBeUndefined();
      const ownersView = serializeOwnersModelFailure(outsideFailure);
      expect(ownersView.title).toBe("The free Player One AI has ended");
      expect(ownersView.noAnswer?.cause).toEqual({
        reason: "trial_ended",
        canConnectOwnAi: true,
      });
    });

    it("leaves an unreadable pool, unreadable store, or paid Player One plan untouched", async () => {
      expect(
        askNoAnswer(emptyStore, { reason: "no_usable_account", error: ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL }),
      ).toBeUndefined();
      expect(askNoAnswer(emptyStore, { reason: "auth" }, { poolId: UNREADABLE_ACCOUNT_POOL_ID })).toBeUndefined();
      expect(
        askNoAnswer(
          emptyStore,
          { provider: "player-one-provider", model: "claude-4", reason: "auth", status: 401 },
          { asked: { provider: "player-one-provider", model: "claude-4" }, failedProfileId: undefined },
        ),
      ).toBeUndefined();

      await withStateDirEnv("trial-ended-unreadable-store-", async () => {
        saveAuthProfileStore(trialStore());
        const file = resolveAuthStorePath();
        const intact = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, "{ damaged", "utf8");
        clearRuntimeAuthProfileStoreSnapshots();
        const unreadableStore = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        try {
          expect(askNoAnswer(unreadableStore, { reason: "auth", status: 401 })).toBeUndefined();
        } finally {
          fs.writeFileSync(file, intact, "utf8");
          clearRuntimeAuthProfileStoreSnapshots();
          ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        }
      });
    });
  });
});

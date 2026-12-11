import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../failover-error.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams,
} from "./run.overflow-compaction.harness.js";

// A3: the run loop's side of a Player One AI plan account's refusal. What a refusal means and the one-check rule are
// pinned in agents/providers/player-one-plan-refusal.test.ts; here the handler is a double, and these cases pin what
// the loop does with each of its answers: one retry after the check, a short retry when busy, the failover it hands
// back (the used-up card, "model not allowed"), and the served call that ends a streak.

const plan = vi.hoisted(() => ({
  read: vi.fn(),
  onRefusal: vi.fn(),
  served: vi.fn(),
  reload: vi.fn(() => true),
}));

vi.mock("../providers/player-one-plan-refusal.js", () => ({
  readPlayerOnePlanRefusal: plan.read,
  createPlayerOnePlanRefusalHandler: () => ({ onRefusal: plan.onRefusal }),
  playerOnePlanRefusalDeps: () => ({}),
  notePlayerOnePlanTurnServed: plan.served,
  reloadPlayerOnePlanAccount: plan.reload,
}));

// The cost of a run that hands its turn over is booked on the way out; the harness's usage double has no reader for it.
vi.mock("../../sessions/run-cost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/run-cost.js")>()),
  addHandedOverRunCost: vi.fn(async () => {}),
}));

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;
let mockedResolveModelAsync: ReturnType<typeof vi.fn>;
let mockedEnsurePlayerOneModelsJson: ReturnType<typeof vi.fn>;
let mockedResolveContextWindowInfo: ReturnType<typeof vi.fn>;
let mockedEvaluateContextWindowGuard: ReturnType<typeof vi.fn>;
let mockedResolveAuthProfileOrder: ReturnType<typeof vi.fn>;
let mockedGetApiKeyForModel: ReturnType<typeof vi.fn>;
let mockedSelectAuthProfile: ReturnType<typeof vi.fn>;

const FORBIDDEN =
  '403: {"message":"API key is not allowed to use model.","type":"permission_error","code":"insufficient_quota"}';

function refusedAttempt(errorMessage = FORBIDDEN) {
  return assistantAttempt("error", errorMessage);
}

function assistantAttempt(stopReason: "error" | "stop", errorMessage?: string) {
  return makeAttemptResult({
    ...(stopReason === "error" ? { assistantTexts: [] } : {}),
    lastAssistant: {
      role: "assistant",
      content: stopReason === "stop" ? [{ type: "text", text: "Hello!" }] : [],
      api: "openai-completions",
      provider: "player-one-provider",
      model: "test-model",
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    } as AssistantMessage,
  });
}

describe("runEmbeddedPiAgent with a Player One AI plan account's refusal", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
    const modelMod = await import("./model.js");
    const modelsConfigMod = await import("../models-config.js");
    const ctxWindowMod = await import("../context-window-guard.js");
    const modelAuthMod = await import("../model-auth.js");
    const authProfilesMod = await import("../auth-profiles.js");
    mockedResolveModelAsync = vi.mocked(modelMod.resolveModelAsync);
    mockedEnsurePlayerOneModelsJson = vi.mocked(modelsConfigMod.ensurePlayerOneModelsJson);
    mockedResolveContextWindowInfo = vi.mocked(ctxWindowMod.resolveContextWindowInfo);
    mockedEvaluateContextWindowGuard = vi.mocked(ctxWindowMod.evaluateContextWindowGuard);
    mockedResolveAuthProfileOrder = vi.mocked(modelAuthMod.resolveAuthProfileOrder);
    mockedGetApiKeyForModel = vi.mocked(modelAuthMod.getApiKeyForModel);
    mockedSelectAuthProfile = vi.mocked(authProfilesMod.selectAuthProfile);
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    plan.read.mockReset();
    plan.onRefusal.mockReset();
    plan.served.mockReset();
    plan.reload.mockReset();
    plan.reload.mockReturnValue(true);
    mockedResolveModelAsync.mockReset();
    mockedResolveModelAsync.mockResolvedValue({
      model: {
        id: "test-model",
        provider: "anthropic",
        contextWindow: 200000,
        api: "messages",
      },
      error: null,
      authStorage: {
        setRuntimeApiKey: vi.fn(),
      },
      modelRegistry: {},
    });
    mockedEnsurePlayerOneModelsJson.mockReset();
    mockedEnsurePlayerOneModelsJson.mockResolvedValue(undefined);
    mockedResolveContextWindowInfo.mockReset();
    mockedResolveContextWindowInfo.mockImplementation((input?: { modelContextWindow?: number }) => ({
      tokens: input?.modelContextWindow ?? 200000, // secret-scan-ok: context window token count
      source: "model",
    }));
    mockedEvaluateContextWindowGuard.mockReset();
    mockedEvaluateContextWindowGuard.mockImplementation(
      (input: { info: { tokens: number; source: string }; warnBelowTokens: number; hardMinTokens: number }) => ({
        tokens: input.info.tokens, // secret-scan-ok: context window token count
        source: input.info.source,
        shouldWarn: input.info.tokens < input.warnBelowTokens,
        shouldBlock: input.info.tokens < input.hardMinTokens,
      }),
    );
    mockedResolveAuthProfileOrder.mockReset();
    mockedResolveAuthProfileOrder.mockReturnValue([]);
    mockedGetApiKeyForModel.mockReset();
    mockedGetApiKeyForModel.mockResolvedValue({
      apiKey: "test-key",
      profileId: "test-profile",
      source: "test",
    });
    mockedSelectAuthProfile.mockReset();
    mockedSelectAuthProfile.mockReturnValue({ profileId: undefined, order: [], allInCooldown: false });
  });

  it("asks the handler about the refusal it read, and retries once after the plan check", async () => {
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "model-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt())
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).toHaveBeenCalledWith(expect.objectContaining({ errorText: FORBIDDEN }));
    expect(plan.onRefusal).toHaveBeenCalledTimes(1);
    expect(plan.reload).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
  });

  it("does not retry when the check removed the account", async () => {
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "key-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    plan.reload.mockReturnValueOnce(false);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt('401: {"error":"unauthorized"}'));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("retries a busy key on the same account", async () => {
    plan.read.mockReturnValueOnce({ kind: "busy" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry", delayMs: 0 });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt("429: {}"))
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
  });

  it("hands back the failover the handler ends the turn with, without a retry", async () => {
    const ended = new FailoverError("Your free Player One AI is used up.", { reason: "rate_limit", status: 429 });
    plan.read.mockReturnValueOnce({ kind: "used-up", until: Date.now() + 60_000 });
    plan.onRefusal.mockResolvedValueOnce({ action: "fail", error: ended });
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt("429: {}"));

    await expect(runEmbeddedPiAgent(overflowBaseRunParams)).rejects.toBe(ended);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
  });

  it("leaves a refusal the plan does not read to the usual handling", async () => {
    plan.read.mockReturnValue(undefined);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt("500: {}"));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).toHaveBeenCalledTimes(1);
    expect(plan.onRefusal).not.toHaveBeenCalled();
    expect(plan.served).not.toHaveBeenCalled();
  });

  it("tells the plan side a turn was served, with the account and the chat, and reads no refusal", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(assistantAttempt("stop"));

    await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).not.toHaveBeenCalled();
    expect(plan.served).toHaveBeenCalledWith({
      profileId: "test-profile",
      sessionKey: overflowBaseRunParams.sessionKey,
    });
  });

  // Trust review of #783, P1-1: retry-after-check must re-run models.json + resolveModelAsync so cross-wire
  // model changes (api, baseUrl, contextWindow) take effect on the one retry.
  it("refreshes resolved model, api, baseUrl, contextWindow and authStorage before retrying after a 403 check", async () => {
    const authStorage1 = { setRuntimeApiKey: vi.fn() };
    const authStorage2 = { setRuntimeApiKey: vi.fn() };
    mockedResolveModelAsync
      .mockResolvedValueOnce({
        model: {
          id: "player-one-ai",
          provider: "player-one-provider",
          api: "anthropic-messages",
          baseUrl: "https://providers.1p.dev/api/provider/anthropic",
          contextWindow: 200_000,
        },
        error: null,
        authStorage: authStorage1,
        modelRegistry: { version: 1 },
      })
      .mockResolvedValueOnce({
        model: {
          id: "player-one-ai",
          provider: "player-one-provider",
          api: "openai-completions",
          baseUrl: "https://providers.1p.dev/v1",
          contextWindow: 128_000,
        },
        error: null,
        authStorage: authStorage2,
        modelRegistry: { version: 2 },
      });
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "model-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt())
      .mockResolvedValueOnce(makeAttemptResult({ promptError: null }));

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      provider: "player-one-provider",
      model: "player-one-ai",
    });

    expect(mockedEnsurePlayerOneModelsJson).toHaveBeenCalledTimes(2);
    expect(mockedResolveModelAsync).toHaveBeenCalledTimes(2);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    const attempt1 = mockedRunEmbeddedAttempt.mock.calls[0]?.[0] as {
      model: { api: string; baseUrl: string; contextWindow: number };
      authStorage: unknown;
    };
    const attempt2 = mockedRunEmbeddedAttempt.mock.calls[1]?.[0] as {
      model: { api: string; baseUrl: string; contextWindow: number };
      authStorage: unknown;
    };
    expect(attempt1.model).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://providers.1p.dev/api/provider/anthropic",
      contextWindow: 200_000,
    });
    expect(attempt2.model).toMatchObject({
      api: "openai-completions",
      baseUrl: "https://providers.1p.dev/v1",
      contextWindow: 128_000,
    });
    expect(attempt2.authStorage).toBe(authStorage2);
    expect(authStorage2.setRuntimeApiKey).toHaveBeenCalledWith("player-one-provider", "test-key");
  });

  // Trust review of #783, P1-2 (1): step.action === "fail" tries advanceAuthProfile() before throwing so a
  // healthy sibling account on player-one-provider can serve the turn.
  it("advances to another usable account on the provider before failing on a used-up or refused plan", async () => {
    const candidates = ["player-one-provider:plan-trial", "player-one-provider:default"];
    mockedResolveAuthProfileOrder.mockReturnValue(candidates);
    mockedSelectAuthProfile.mockImplementation((input?: { exclude?: Set<string> }) => {
      const next = candidates.find((id) => !input?.exclude?.has(id));
      return { profileId: next, order: candidates, allInCooldown: false, isProbe: false };
    });
    mockedGetApiKeyForModel.mockImplementation(async (input?: { profileId?: string }) => ({
      apiKey: input?.profileId === "player-one-provider:default" ? "manual-key" : "trial-key", // secret-scan-ok: test stub
      profileId: input?.profileId ?? "player-one-provider:plan-trial",
      source: "test",
    }));
    const ended = new FailoverError("Your free Player One AI is used up.", { reason: "rate_limit", status: 429 });
    plan.read.mockReturnValueOnce({ kind: "used-up", until: Date.now() + 60_000 });
    plan.onRefusal.mockResolvedValueOnce({ action: "fail", error: ended });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(refusedAttempt("429: {}"))
      .mockResolvedValueOnce(assistantAttempt("stop"));

    const result = await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      provider: "player-one-provider",
      model: "player-one-ai",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
    expect(plan.served).toHaveBeenCalledWith({
      profileId: "player-one-provider:default",
      sessionKey: overflowBaseRunParams.sessionKey,
    });
  });

  // Trust review of #783, P1-2 (2): promptError carrying a 403/429 refusal runs readPlayerOnePlanRefusal
  // before reportThroughSeam so the one re-check / retry or used-up card still applies.
  it("handles a plan refusal thrown as promptError before generic failover", async () => {
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "model-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    mockedRunEmbeddedAttempt
      .mockResolvedValueOnce(makeAttemptResult({ promptError: new Error(FORBIDDEN), lastAssistant: undefined }))
      .mockResolvedValueOnce(assistantAttempt("stop"));

    const result = await runEmbeddedPiAgent(overflowBaseRunParams);

    expect(plan.read).toHaveBeenCalledWith(expect.objectContaining({ errorText: FORBIDDEN }));
    expect(plan.onRefusal).toHaveBeenCalledTimes(1);
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(result.meta.error).toBeUndefined();
  });

  // Second look of #783, P3: re-run evaluateContextWindowGuard on the refreshed model and skip the retry
  // if the model change drops the context window below CONTEXT_WINDOW_HARD_MIN_TOKENS.
  it("skips the retry when the refreshed model drops below the context window hard minimum", async () => {
    const authStorage1 = { setRuntimeApiKey: vi.fn() };
    const authStorage2 = { setRuntimeApiKey: vi.fn() };
    mockedResolveModelAsync
      .mockResolvedValueOnce({
        model: {
          id: "player-one-ai",
          provider: "player-one-provider",
          api: "anthropic-messages",
          baseUrl: "https://providers.1p.dev/api/provider/anthropic",
          contextWindow: 200_000,
        },
        error: null,
        authStorage: authStorage1,
        modelRegistry: { version: 1 },
      })
      .mockResolvedValueOnce({
        model: {
          id: "player-one-ai",
          provider: "player-one-provider",
          api: "openai-completions",
          baseUrl: "https://providers.1p.dev/v1",
          contextWindow: 512,
        },
        error: null,
        authStorage: authStorage2,
        modelRegistry: { version: 2 },
      });
    plan.read.mockReturnValueOnce({ kind: "recheck", cause: "model-refused" });
    plan.onRefusal.mockResolvedValueOnce({ action: "retry-after-check" });
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(refusedAttempt());

    await runEmbeddedPiAgent({
      ...overflowBaseRunParams,
      provider: "player-one-provider",
      model: "player-one-ai",
    });

    expect(mockedEvaluateContextWindowGuard).toHaveBeenCalledTimes(2);
    expect(mockedEvaluateContextWindowGuard).toHaveBeenLastCalledWith(
      expect.objectContaining({
        info: expect.objectContaining({ tokens: 512 }),
      }),
    );
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(authStorage2.setRuntimeApiKey).not.toHaveBeenCalled();
  });
});

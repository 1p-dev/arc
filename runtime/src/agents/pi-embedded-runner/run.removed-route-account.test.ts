/**
 * The account a rule, pool or default names can be removed after a turn read its route: before the walk, or while the
 * turn waits for its chat's lane. Only the chat's own account may then answer. Without one that can, the turn stops, as
 * one that starts afterwards does: neither another account nor another model takes its place.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../../config/sessions/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { deleteAuthProfile } from "../auth-profiles/profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../auth-profiles/store.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "../context-cache.js";
import { FailoverError } from "../failover-error.js";
import { isModelFallbackFailureError } from "../model-fallback-failure.js";
import { runWithModelFallback, shouldPromoteFallback } from "../model-fallback.js";
import { REMOVED_ROUTE_ACCOUNT_ERROR_CODE } from "../routing/removed-account-refusal.js";
import type { RemovedAccountCause } from "../routing/removed-accounts.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { resolveSessionLane } from "./lanes.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import { ModelSwitchRequest } from "./run/model-switch-seam.js";

const attempt = vi.hoisted(() => ({
  accounts: [] as Array<string | undefined>,
  canLeave: [] as Array<boolean | undefined>,
}));

vi.mock("./run/attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./run/attempt.js")>()),
  runEmbeddedAttempt: async (params: { authProfileId?: string; canLeaveLimitedAccount?: boolean }) => {
    attempt.accounts.push(params.authProfileId);
    attempt.canLeave.push(params.canLeaveLimitedAccount);
    return makeAttemptResult({ assistantTexts: ["ok"] });
  },
}));
vi.mock("../models-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../models-config.js")>()),
  ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({ getGlobalHookRunner: vi.fn(() => undefined) }));
vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({ dispose: async () => undefined })),
}));
vi.mock("../runtime-plugins.js", () => ({ ensureRuntimePluginsLoaded: vi.fn() }));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
  resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
  readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
}));
vi.mock("./model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: "anthropic-messages",
      provider,
      baseUrl: `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
    },
    error: undefined,
    authStorage: { setRuntimeApiKey: vi.fn() },
    modelRegistry: {},
  }),
}));

const { runEmbeddedPiAgent } = await import("./run.js");

const NAMED = "anthropic:named";
const LIVE = "anthropic:live-sibling";
const THIRD = "anthropic:third";
const SESSION_KEY = "agent:main:waits-in-lane";

describe("a turn whose route names an account, waiting for its chat's lane", () => {
  let dir = "";
  let cfg: PlayerOneConfig;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-route-account-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "1");
    recheckAuthSingleStoreEnabled();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    clearSessionStoreCacheForTest();
    cfg = { session: { store: path.join(dir, "sessions.json") } } as PlayerOneConfig;
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [NAMED]: { type: "api_key", provider: "anthropic", key: "sk-named" }, // secret-scan-ok
          [LIVE]: { type: "api_key", provider: "anthropic", key: "sk-live" }, // secret-scan-ok
          [THIRD]: { type: "api_key", provider: "anthropic", key: "sk-third" }, // secret-scan-ok
          "openai:live": { type: "api_key", provider: "openai", key: "sk-openai" }, // secret-scan-ok
        },
        accountPlace: { [NAMED]: "routable", [LIVE]: "routable", [THIRD]: "routable", "openai:live": "routable" },
      },
      dir,
    );
    clearRuntimeAuthProfileStoreSnapshots();
    await upsertSessionStoreEntry({
      storePath: path.join(dir, "sessions.json"),
      sessionKey: SESSION_KEY,
      entry: { sessionId: "s-waits", updatedAt: Date.now() },
    });
    attempt.accounts = [];
    attempt.canLeave = [];
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The turn waits behind another one in its chat; `meanwhile` runs before it gets the lane. */
  async function runBehindAnotherTurn(first: string, meanwhile: () => Promise<unknown>) {
    return await runTurn([...new Set([first, NAMED, LIVE, THIRD])], meanwhile);
  }

  async function runTurn(
    accounts: string[],
    meanwhile?: () => Promise<unknown>,
    /** Runs before each attempt, which its throw replaces. */
    before?: (attemptNumber: number) => Promise<void>,
  ) {
    const models: string[] = [];
    let release = () => {};
    const busy = meanwhile
      ? enqueueCommandInLane(resolveSessionLane(SESSION_KEY), () => new Promise<void>((resolve) => (release = resolve)))
      : undefined;
    let queued = () => {};
    const isQueued = new Promise<void>((resolve) => (queued = resolve));
    const turn = runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5-5",
      agentDir: dir,
      primaryAllowedProfileIds: accounts,
      primaryAllowedInOrder: true,
      primaryRouteProfileId: NAMED,
      fallbacksOverride: ["openai/gpt-5.5"],
      includeFallbackTransition: true,
      run: async (provider, model, options) => {
        models.push(`${provider}/${model}`);
        await before?.(models.length);
        return await runEmbeddedPiAgent({
          sessionId: "s-waits",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(dir, "s-waits.jsonl"),
          workspaceDir: dir,
          agentDir: dir,
          config: cfg,
          prompt: "hello",
          provider,
          model,
          ...(options?.allowedProfileIds
            ? {
                allowedProfileIds: options.allowedProfileIds,
                authProfileId: options.allowedProfileIds[0],
                authProfileIdSource: "auto" as const,
              }
            : {}),
          ...(options?.allowedInOrder ? { allowedInOrder: true } : {}),
          ...(options?.routeAccount ? { routeAccount: options.routeAccount } : {}),
          callerHasFallbacks: true,
          ...(options?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
          onQueued: () => queued(),
          timeoutMs: 10_000,
          runId: "run-waits",
        });
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (meanwhile) {
      await isQueued;
      await meanwhile();
      release();
      await busy;
    }
    return { error: await turn, models };
  }

  const remove =
    (removedBy: RemovedAccountCause, ...others: string[]) =>
    async () => {
      for (const profileId of [NAMED, ...others]) {
        expect(await deleteAuthProfile({ profileId, agentDir: dir, removedBy })).toMatchObject({ status: "deleted" });
      }
    };

  const reachesLimit = (profileId: string) =>
    updateAuthProfileStoreWithLock({
      agentDir: dir,
      updater: (store) => {
        store.usageStats = {
          ...store.usageStats,
          [profileId]: { errorCount: 0, usageCooldownUntil: Date.now() + 7_200_000, usageCooldownReason: "5h-limit" },
        };
        return true;
      },
    });

  function expectStopped({ error, models }: { error: unknown; models: string[] }) {
    if (!isModelFallbackFailureError(error)) {
      throw new Error(`the turn didn't stop: ${String(error)}`);
    }
    expect(attempt.accounts).not.toContain(THIRD);
    expect(models).not.toContain("openai/gpt-5.5");
    expect(error.attempts.at(-1)?.code).toBe(REMOVED_ROUTE_ACCOUNT_ERROR_CODE);
    expect(shouldPromoteFallback(error.attempts)).toBe(false);
    expect(error.presentation.title).toBe("The account in your routing was removed");
  }

  it("runs on that account while it is there", async () => {
    const { error } = await runBehindAnotherTurn(NAMED, async () => {});
    expect(error).toBeUndefined();
    expect(attempt.accounts).toEqual([NAMED]);
  });

  it("stops when it was removed in Arc meanwhile, on no other account or model, and says so", async () => {
    const { error, models } = await runBehindAnotherTurn(NAMED, remove("operator"));

    expect(attempt.accounts).toEqual([]);
    expect(models).toEqual(["anthropic/claude-opus-5-5"]);
    if (!isModelFallbackFailureError(error)) {
      throw new Error(`the turn didn't stop: ${String(error)}`);
    }
    expect(error.attempts.map((entry) => entry.code)).toEqual([REMOVED_ROUTE_ACCOUNT_ERROR_CODE]);
    expect(shouldPromoteFallback(error.attempts)).toBe(false);
    expect(error.presentation.title).toBe("The account in your routing was removed");
    expect(error.presentation.message).toContain("No other account or model takes its place.");
    expect(error.presentation.message).not.toContain(NAMED);
  });

  it("stops when the chat's placed account was removed with it", async () => {
    const stopped = await runBehindAnotherTurn(LIVE, remove("provider-disconnect", LIVE));
    expectStopped(stopped);
    expect(attempt.accounts).toEqual([]);
  });

  it("stops when the chat's own account reached its limit meanwhile, and asks no other", async () => {
    expectStopped(
      await runBehindAnotherTurn(LIVE, async () => {
        await remove("operator")();
        await reachesLimit(LIVE);
      }),
    );
  });

  it("stops before any model when it was removed before the walk, also with no other account for the model", async () => {
    await remove("operator")();
    for (const accounts of [[NAMED, LIVE, THIRD], [NAMED]]) {
      const stopped = await runTurn(accounts);
      expectStopped(stopped);
      expect(stopped.models).toEqual([]);
    }
  });

  it("removed before the walk, leaves the turn to the chat's own account, and to no other at its limit", async () => {
    await remove("operator")();
    expect((await runTurn([LIVE, NAMED, THIRD])).error).toBeUndefined();
    expect(attempt.accounts).toEqual([LIVE]);

    await reachesLimit(LIVE);
    expectStopped(await runTurn([LIVE, NAMED, THIRD]));
  });

  it("waits out a short limit on the chat's own account, since no other account or model may answer", async () => {
    // Held to it while the turn waits for its lane, then before the walk.
    await runBehindAnotherTurn(LIVE, remove("operator"));
    await runTurn([LIVE, NAMED, THIRD]);
    expect(attempt.accounts).toEqual([LIVE, LIVE]);
    expect(attempt.canLeave).toEqual([false, false]);
  });

  it("leaves a limited account at once while the one the route names is there", async () => {
    await runTurn([LIVE, NAMED, THIRD]);
    expect(attempt.canLeave).toEqual([true]);
  });

  const OPUS = { provider: "anthropic", model: "claude-opus-5-5" };
  const GPT = { provider: "openai", model: "gpt-5.5" };

  it("keeps to the chat's own account when the agent changes only its effort", async () => {
    await remove("operator")();
    const { error, models } = await runTurn([LIVE, NAMED, THIRD], undefined, async (attemptNumber) => {
      if (attemptNumber === 1) {
        await reachesLimit(LIVE);
        throw new ModelSwitchRequest({ from: OPUS, target: { ...OPUS, thinkLevel: "high" } });
      }
    });
    expectStopped({ error, models });
    expect(attempt.accounts).toEqual([]);
  });

  it("keeps to the chat's own account on the way back from a model the agent chose", async () => {
    await remove("operator")();
    const { error, models } = await runTurn([LIVE, NAMED, THIRD], undefined, async (attemptNumber) => {
      if (attemptNumber === 1) {
        throw new ModelSwitchRequest({ from: OPUS, target: GPT });
      }
      if (attemptNumber === 2) {
        await reachesLimit(LIVE);
        throw new FailoverError("rate limited", { ...GPT, reason: "rate_limit", status: 429 });
      }
    });
    expect(models.slice(0, 2)).toEqual(["anthropic/claude-opus-5-5", "openai/gpt-5.5"]);
    expect(models.slice(2)).not.toContain("openai/gpt-5.5");
    expect(attempt.accounts).toEqual([]);
    expect(isModelFallbackFailureError(error) && error.attempts.at(-1)?.code).toBe(REMOVED_ROUTE_ACCOUNT_ERROR_CODE);
  });

  it.each([
    { own: LIVE, asked: ["anthropic/small-context"] },
    { own: undefined, asked: [] },
  ])("stops after a compaction that found it removed, with the chat's own account $own", async ({ own, asked }) => {
    // Neither has a window of its own in the catalogue, which would win over the one set here.
    const windows = ["anthropic/small-context", "openai/small-context"];
    windows.forEach((ref) => MODEL_CONTEXT_TOKEN_CACHE.set(ref, 8_000));
    const models: string[] = [];
    try {
      const error: unknown = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "small-context",
        agentDir: dir,
        primaryAllowedProfileIds: [...(own ? [own] : []), NAMED, THIRD],
        primaryRouteProfileId: NAMED,
        fallbacksOverride: ["openai/small-context"],
        sessionInputTokens: 180_000,
        beforeUndersizedCandidate: async ({ routeAccount }) => {
          expect(routeAccount?.profileId).toBe(NAMED);
          routeAccount?.onRemoved({ profileId: NAMED, removedAt: Date.now(), cause: "operator" }, own);
          return { compacted: own !== undefined, projectedInputTokens: 4_000 };
        },
        run: async (provider, model) => {
          models.push(`${provider}/${model}`);
          throw new FailoverError("rate limited", { provider, model, reason: "rate_limit", status: 429 });
        },
      }).catch((err: unknown) => err);
      expectStopped({ error, models });
      expect(models).toEqual(asked);
    } finally {
      windows.forEach((ref) => MODEL_CONTEXT_TOKEN_CACHE.delete(ref));
    }
  });

  it("goes on with the next account when its router dropped it", async () => {
    const { error } = await runBehindAnotherTurn(NAMED, remove("router-dropped"));
    expect(error).toBeUndefined();
    expect(attempt.accounts).toEqual([LIVE]);
  });

  it("runs on the chat's own account, which goes first, whatever happens to the one the route names", async () => {
    const { error } = await runBehindAnotherTurn(LIVE, remove("operator"));
    expect(error).toBeUndefined();
    expect(attempt.accounts).toEqual([LIVE]);
  });
});

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isBenchableFailureReason } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import { onAgentEvent, resetAgentEventsForTest } from "../infra/agent-events.js";
import type { AgentEventPayload } from "../infra/agent-events.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { GatewayDrainingError } from "../process/command-queue.js";
import { MANAGED_GROQ_PROFILE_ID, MANAGED_GROQ_PROFILE_MARKER } from "../vault/managed-infrastructure-credentials.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles.js";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import { FailoverError } from "./failover-error.js";
import { isAnthropicBillingError } from "./live-test-keys.js";
import {
  combineModelFallbackAbortSignals,
  runWithImageModelFallback,
  runWithModelFallback,
  shouldFlagRouteCandidateUnavailable,
  shouldPromoteFallback,
  formatFallbackAttemptReason,
} from "./model-fallback.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "./routing/pools-store.js";
import { setModelSwitch } from "./routing/store.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
  seedRoutingDefaultChain,
} from "./test-helpers/model-fallback-config-fixture.js";

// Every provider the chain names is connected (an auth profile each): the router keeps only connected
// providers' rows, so a fixture with nothing connected now gets "no model provider is connected".
const makeCfg = makeConnectedModelFallbackCfg;

afterEach(() => {
  resetModelFallbackFixture();
  // The instance keeps ONE credential store, so a test that saves accounts "to its own dir" saves them
  // to the store every later test reads. The router counts that store's accounts as connected providers
  // (791ee6553b), so one test's Groq account left the next test's openai/anthropic chain unconnected.
  saveAuthProfileStore({ version: AUTH_STORE_VERSION, profiles: {} });
  clearRuntimeAuthProfileStoreSnapshots();
});

describe("combineModelFallbackAbortSignals", () => {
  it("preserves either signal unchanged and relays the first structured abort reason", () => {
    const caller = new AbortController();
    const candidate = new AbortController();

    expect(combineModelFallbackAbortSignals(caller.signal, undefined)).toBe(caller.signal);
    expect(combineModelFallbackAbortSignals(undefined, candidate.signal)).toBe(candidate.signal);

    const combined = combineModelFallbackAbortSignals(caller.signal, candidate.signal);
    candidate.abort("candidate_timeout");

    expect(combined?.aborted).toBe(true);
    expect(combined?.reason).toBe("candidate_timeout");
    expect(caller.signal.aborted).toBe(false);
  });
});

describe("shouldPromoteFallback", () => {
  it("promotes on durable first-attempt failures, including model_not_found", () => {
    // Region-gated models (xAI grok 403) classify as model_not_found since
    // 2026-07-10; the selection must move off a model that can never answer,
    // or the picker re-runs the dead chain on every send (live hit on mai).
    expect(shouldPromoteFallback([{ reason: "model_not_found" }])).toBe(true);
    expect(shouldPromoteFallback([{ reason: "auth" }])).toBe(true);
    expect(shouldPromoteFallback([{ reason: "auth_permanent" }])).toBe(true);
    expect(shouldPromoteFallback([{ reason: "billing" }])).toBe(true);
  });

  it("does not promote on transient or unknown first-attempt failures (operator, 2026-08-20: a fallback is not a pick)", () => {
    // A transient fault must not pin the chat to its fallback -- the next turn
    // re-resolves from the chain primary organically.
    expect(shouldPromoteFallback([{ reason: "rate_limit" }])).toBe(false);
    expect(shouldPromoteFallback([{ reason: "overloaded" }])).toBe(false);
    expect(shouldPromoteFallback([{ reason: "timeout" }])).toBe(false);
    expect(shouldPromoteFallback([{ reason: "unknown" }])).toBe(false);
    expect(shouldPromoteFallback([])).toBe(false);
  });
});

describe("shouldFlagRouteCandidateUnavailable", () => {
  it("does not quarantine a route candidate when a hook dispatched a different model", () => {
    const error = new FailoverError("Model not found: player-one-test-harness/anthropic-64k", {
      reason: "model_not_found",
      provider: "player-one-test-harness",
      model: "anthropic-64k",
    });

    expect(shouldFlagRouteCandidateUnavailable({ provider: "openai-codex", model: "gpt-5.6-terra" }, error)).toBe(
      false,
    );
  });

  it("quarantines the candidate when the failure identifies the same model", () => {
    const error = new FailoverError("Model not found: openai-codex/gpt-5.6-terra", {
      reason: "model_not_found",
      provider: "openai-codex",
      model: "gpt-5.6-terra",
    });

    expect(shouldFlagRouteCandidateUnavailable({ provider: "openai-codex", model: "gpt-5.6-terra" }, error)).toBe(true);
  });
});

describe("run-level fallback failure event", () => {
  // #542: while the runtime drains for a restart, the queue rejects every
  // candidate with GatewayDrainingError. That is not a FailoverError, so a walk
  // that recorded each attempt as `unknown` would burn the whole chain and tell
  // the operator that no working model is configured.
  it("stops the walk on a draining gateway instead of burning the chain", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai-codex/gpt-5.6-terra"] },
        },
      },
    });
    const run = vi.fn().mockRejectedValue(new GatewayDrainingError());

    await expect(
      runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-5",
        runId: "run-draining",
        run,
      }),
    ).rejects.toMatchObject({ presentation: { reason: "gateway_restarting" } });

    // The falsifying measurement: the SECOND model is never tried. Before the
    // fix this was 2, and the card counted them as evidence of a broken chain.
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([true, false, undefined])("hands the card what the caller knows of the message: held %s", async (held) => {
    const failure: any = await runWithModelFallback({
      cfg: makeCfg(),
      provider: "anthropic",
      model: "claude-opus-5",
      fallbacksOverride: [],
      isMessageHeld: () => held,
      run: vi.fn().mockRejectedValue(new GatewayDrainingError()),
    }).catch((err: unknown) => err);

    expect(failure.presentation.attempts).toHaveLength(1);
    expect(failure.presentation.attempts[0].messageHeld).toBe(held);
  });

  // #715: a sandbox with `mode: "all"` and the "docker" backend on a pod with no
  // Docker makes `execDockerRaw` throw ENOENT INSIDE every model attempt, before
  // any provider is contacted. A walk that counted each one as a failed candidate
  // (reason=unknown) would burn every model, present a provider outage and pause
  // the accounts.
  it("stops the walk on a local configuration fault and blames no provider (#715)", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai-codex/gpt-5.6-terra"] },
        },
      },
    });
    // The live error, verbatim in shape: a plain Error that POSITIVELY names
    // itself a config fault with the INVALID_CONFIG code. It is not a
    // FailoverError and its message classifies as no provider verdict.
    const sandboxFault = Object.assign(
      new Error(
        'Sandbox mode requires Docker, but the "docker" command was not found in PATH. Install Docker (and ensure "docker" is available), or set `agents.defaults.sandbox.mode=off` to disable sandboxing.',
      ),
      { code: "INVALID_CONFIG" },
    );
    const run = vi.fn().mockRejectedValue(sandboxFault);
    const onError = vi.fn();

    const failure: any = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5",
      runId: "run-invalid-config",
      run,
      onError,
    }).then(
      () => null,
      (err) => err,
    );

    // 1. The run fails at the FIRST candidate: no second model is tried.
    expect(run).toHaveBeenCalledTimes(1);
    // 2. No candidate is reported failed to the caller, so nothing downstream
    //    treats a healthy model as broken.
    expect(onError).not.toHaveBeenCalled();
    // 3. One truthful row, and it is not a dispatch: no provider was contacted.
    expect(failure.presentation.reason).toBe("invalid_config");
    expect(failure.presentation.attempts).toHaveLength(1);
    expect(failure.presentation.attempts[0]?.dispatched).toBeUndefined();
    // 4. No account is paused or cooled: the reason does not bench a profile.
    expect(isBenchableFailureReason("invalid_config")).toBe(false);
    // 5. The REAL message reaches the card, in place of a headline that would
    //    send the operator hunting a provider outage that never happened.
    expect(failure.presentation.message).toContain('the "docker" command was not found in PATH');
    expect(failure.presentation.message).not.toContain("returned an error we could not read");
    expect(failure.presentation.message).not.toContain("account is paused");
    expect(failure.presentation.title).toBe("This instance is misconfigured");
  });

  // The negative twin, and the regression a careless fix to the case above
  // would cause: "an error we do not recognise" must NOT stop the walk. Only
  // an error that positively asserts it is a local config fault may. An
  // unreadable PROVIDER error is still the provider's, and the next provider
  // may well answer.
  it("still walks the whole chain on an unrecognised PROVIDER error (#715 negative twin)", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-5", fallbacks: ["openai-codex/gpt-5.6-terra"] },
        },
      },
    });
    // No code, no status, no recognisable message: this is exactly the
    // "unknown" class, and it must behave today exactly as it did before.
    const run = vi.fn().mockRejectedValue(new Error("provider said something we cannot read"));

    const failure: any = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-5",
      runId: "run-unreadable-provider",
      run,
    }).then(
      () => null,
      (err) => err,
    );

    expect(run).toHaveBeenCalledTimes(2);
    expect(failure.presentation.reason).toBe("unknown");
    expect(failure.presentation.attempts).toHaveLength(2);
    expect(failure.presentation.attempts.every((attempt: any) => attempt.dispatched === true)).toBe(true);
  });

  it("emits safe terminal copy with the raw multi-attempt summary in structured details", async () => {
    // Live hit 2026-07-10 (runId c872180e...): a region-gated primary was
    // reported to the chat/durable entry only as the fallback's quota error.
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: { primary: "xai/grok-4.5", fallbacks: ["openai/gpt-5.2"] },
        },
      },
    });
    const events: AgentEventPayload[] = [];
    onAgentEvent((evt) => events.push(evt));
    try {
      const run = vi
        .fn()
        .mockRejectedValueOnce(
          new FailoverError('403 "The model grok-4.5 is not available in your region."', {
            reason: "model_not_found",
            status: 403,
          }),
        )
        .mockRejectedValueOnce(
          new FailoverError("API rate limit reached. Please try again later.", {
            reason: "rate_limit",
            status: 429,
          }),
        );
      await expect(
        runWithModelFallback({
          cfg,
          provider: "xai",
          model: "grok-4.5",
          runId: "run-summary",
          run,
        }),
      ).rejects.toThrow("All models failed (2)");
      const errorEvents = events.filter(
        (evt) => evt.runId === "run-summary" && evt.stream === "lifecycle" && evt.data?.phase === "error",
      );
      expect(errorEvents).toHaveLength(1);
      const message = errorEvents[0]?.data?.error;
      expect(typeof message).toBe("string");
      // Property first: the raw multi-attempt summary must never reach the
      // customer. Asserted before the copy so a legitimate wording change
      // cannot stop this check running (it did stop one, 2026-08-22).
      expect(message).not.toContain("All models failed");
      expect(message).toContain("Admin → Routing & Models");
      // Copy: both attempts WERE classified, they merely disagree, so the card
      // names the real causes -- which is what this case's own live hit was
      // about (#686; the 2026-08-25 ruling's unreadable-error copy still stands
      // for a genuinely unclassified attempt, pinned in
      // model-fallback-failure.mixed-causes.test.ts).
      expect(message).toContain("xai/grok-4.5: model not found");
      expect(message).toContain("openai/gpt-5.2: rate-limited");
      expect(message).not.toContain("returned an error we could not read");
      const rawError = errorEvents[0]?.data?.rawError;
      expect(typeof rawError).toBe("string");
      expect(rawError).toContain("All models failed (2)");
      expect(rawError).toContain("xai/grok-4.5");
      expect(rawError).toContain("not available in your region");
      expect(rawError).toContain("openai/gpt-5.2");
      expect(rawError).toContain("rate limit");
      expect(errorEvents[0]?.data?.modelFailure).toMatchObject({
        // The LEADING cause -- the requested model's own reason, from canon's
        // ranking -- so the transport status describes the failure instead of a
        // 500 nobody can act on (#686).
        reason: "model_not_found",
        // Two providers attempted, so no single provider is named.
        title: "No model could serve this turn",
        attempts: [
          { provider: "xai", model: "grok-4.5", reason: "model_not_found" },
          { provider: "openai", model: "gpt-5.2", reason: "rate_limit" },
        ],
      });
    } finally {
      resetAgentEventsForTest();
    }
  });

  it("emits one terminal event for an unclassified exhausted error", async () => {
    const events: AgentEventPayload[] = [];
    const stop = onAgentEvent((event) => events.push(event));
    try {
      await expect(
        runWithModelFallback({
          cfg: makeCfg(),
          provider: "unknown-provider",
          model: "unknown-model",
          fallbacksOverride: [],
          runId: "run-raw-error",
          run: async () => {
            throw new Error("transport disconnected unexpectedly");
          },
        }),
      ).rejects.toThrow("transport disconnected unexpectedly");

      expect(
        events.filter(
          (event) => event.runId === "run-raw-error" && event.stream === "lifecycle" && event.data.phase === "error",
        ),
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            error:
              "⚠️ unknown-provider returned an error we could not read. The account is paused briefly as a precaution. Try again in a moment, or switch to another connected provider under Admin → Routing & Models.",
            rawError: expect.stringContaining("transport disconnected unexpectedly"),
            modelFailure: expect.objectContaining({ reason: "unknown" }),
          }),
        }),
      ]);
    } finally {
      stop();
      resetAgentEventsForTest();
    }
  });

  it("reports a connected provider outside the chain without attempting it", async () => {
    await withTempAuthStore(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          "openai:default": {
            type: "api_key",
            provider: "openai",
            key: "test-key",
          },
        },
      },
      async (agentDir) => {
        const events: AgentEventPayload[] = [];
        const stop = onAgentEvent((event) => events.push(event));
        try {
          const run = vi.fn().mockRejectedValue(
            new FailoverError("401 invalid oauth token", {
              reason: "auth",
              provider: "anthropic",
              status: 401,
            }),
          );
          await expect(
            runWithModelFallback({
              cfg: makeCfg({
                agents: {
                  defaults: {
                    model: { primary: "anthropic/claude-test", fallbacks: [] },
                  },
                },
              }),
              agentDir,
              provider: "anthropic",
              model: "claude-test",
              runId: "run-outside-provider",
              run,
            }),
          ).rejects.toThrow("All models failed (1)");

          expect(run).toHaveBeenCalledTimes(1);
          expect(run).toHaveBeenCalledWith("anthropic", "claude-test");
          const event = events.find(
            (candidate) =>
              candidate.runId === "run-outside-provider" &&
              candidate.stream === "lifecycle" &&
              candidate.data?.phase === "error",
          );
          expect(event?.data?.modelFailure).toMatchObject({
            reason: "auth",
            action: { path: "/admin/accounts" },
            availableProviders: [{ provider: "openai", label: "OpenAI" }],
          });
        } finally {
          stop();
          resetAgentEventsForTest();
        }
      },
    );
  });

  // #764: an instance given the platform's Groq key for voice transcription holds
  // it as a managed infrastructure account. That account is not a chat provider
  // the operator connected, so the hint must never offer it; an operator's own
  // Groq account, identical apart from the marker, still is.
  async function outsideChainHintFor(groqProfile: {
    profileId: string;
    provider?: string;
    metadata?: Record<string, string>;
  }) {
    return withTempAuthStore(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          [groqProfile.profileId]: {
            type: "api_key",
            provider: groqProfile.provider ?? "groq",
            key: "test-groq-key",
            ...(groqProfile.metadata ? { metadata: groqProfile.metadata } : {}),
          },
        },
      },
      async (agentDir) => {
        const events: AgentEventPayload[] = [];
        const stop = onAgentEvent((event) => events.push(event));
        const runId = `run-outside-groq-${groqProfile.profileId}`;
        try {
          await expect(
            runWithModelFallback({
              cfg: makeCfg({
                agents: { defaults: { model: { primary: "anthropic/claude-test", fallbacks: [] } } },
              }),
              agentDir,
              provider: "anthropic",
              model: "claude-test",
              runId,
              run: vi
                .fn()
                .mockRejectedValue(
                  new FailoverError("401 invalid oauth token", { reason: "auth", provider: "anthropic", status: 401 }),
                ),
            }),
          ).rejects.toThrow("All models failed (1)");
          return events.find(
            (candidate) =>
              candidate.runId === runId && candidate.stream === "lifecycle" && candidate.data?.phase === "error",
          )?.data;
        } finally {
          stop();
          resetAgentEventsForTest();
        }
      },
    );
  }

  it("never names the platform's managed Groq transcription account as a connected provider (#764)", async () => {
    const data = await outsideChainHintFor({
      profileId: "groq:easy-infrastructure",
      metadata: { vaultManaged: MANAGED_GROQ_PROFILE_MARKER },
    });

    const failure = data?.modelFailure as { availableProviders?: unknown[] } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.availableProviders ?? []).toEqual([]);
    expect(String(data?.error)).not.toMatch(/groq/i);
  });

  it("never names Player One Provider, where the platform's key now lives, as a connected provider", async () => {
    const data = await outsideChainHintFor({
      profileId: MANAGED_GROQ_PROFILE_ID,
      provider: "player-one-voice",
      metadata: { vaultManaged: MANAGED_GROQ_PROFILE_MARKER },
    });

    const failure = data?.modelFailure as { availableProviders?: unknown[] } | undefined;
    expect(failure?.availableProviders ?? []).toEqual([]);
    expect(String(data?.error)).not.toMatch(/player-one-voice|player one provider/i);
  });

  it("never falls back to Player One Provider, even when a chain names it", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("bad request")).mockResolvedValueOnce("ok");

    await runWithModelFallback({
      cfg: makeCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: ["player-one-voice/whisper-large-v3-turbo", "anthropic/claude-haiku-3-5"],
      run,
    });

    expect(run.mock.calls.map((call) => call[0])).toEqual(["openai", "anthropic"]);
  });

  it("still names an operator's own Groq account outside the chain (#764)", async () => {
    const data = await outsideChainHintFor({
      profileId: "groq:default",
      metadata: { vaultManaged: "provider-link-v2" },
    });

    expect(data?.modelFailure).toMatchObject({ availableProviders: [{ provider: "groq" }] });
  });

  it("scopes the failure hint to the turn's pool and never suggests accounts outside it", async () => {
    await withTempAuthStore(
      {
        version: AUTH_STORE_VERSION,
        profiles: {
          "t-route:default": { type: "api_key", provider: "t-route", key: "k-probe" }, // secret-scan-ok
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "k-claude" }, // secret-scan-ok
          "openai:default": { type: "api_key", provider: "openai", key: "k-openai" }, // secret-scan-ok
          "groq:default": { type: "api_key", provider: "groq", key: "k-groq" }, // secret-scan-ok
        },
      },
      async (agentDir) => {
        const cfg = makeCfg({
          agents: { defaults: { model: { primary: "t-route/probe", fallbacks: [] } } },
        });
        writeAccountPool({
          id: DEFAULT_ACCOUNT_POOL_ID,
          name: DEFAULT_ACCOUNT_POOL_NAME,
          isDefault: true,
          accountOrder: ["anthropic:default", "openai:default", "groq:default"],
          strategy: { kind: "inherit" },
        });
        writeAccountPool({
          id: "route-test",
          name: "Route test",
          isDefault: false,
          accountOrder: ["t-route:default"],
          strategy: { kind: "inherit" },
        });

        const runPinnedFail = async (runId: string, turnContext: { outside: boolean; unattended: boolean }) => {
          const events: AgentEventPayload[] = [];
          const stop = onAgentEvent((event) => events.push(event));
          try {
            await expect(
              runWithModelFallback({
                cfg,
                agentDir,
                provider: "t-route",
                model: "probe",
                poolId: "route-test",
                turnContext,
                runId,
                run: vi
                  .fn()
                  .mockRejectedValue(
                    new FailoverError("endpoint down", { reason: "timeout", provider: "t-route", status: 504 }),
                  ),
              }),
            ).rejects.toThrow("All models failed (1)");
            return events.find(
              (candidate) =>
                candidate.runId === runId && candidate.stream === "lifecycle" && candidate.data?.phase === "error",
            )?.data;
          } finally {
            stop();
            resetAgentEventsForTest();
          }
        };

        // 1. No other account in "Route test": never points to Claude/OpenAI/Groq outside the pool.
        const emptyData = await runPinnedFail("run-pool-hint-empty", { outside: false, unattended: false });
        const emptyFailure = emptyData?.modelFailure as { availableProviders?: unknown[] } | undefined;
        expect(emptyFailure?.availableProviders).toEqual([]);
        expect(String(emptyData?.error)).toContain("didn't answer in time");
        expect(String(emptyData?.error)).not.toMatch(/Claude|OpenAI|Groq|route-test/i);

        // 2. Add OpenAI to "Route test" (leaving Claude and Groq outside): names only OpenAI.
        writeAccountPool({
          id: "route-test",
          name: "Route test",
          isDefault: false,
          accountOrder: ["t-route:default", "openai:default"],
          strategy: { kind: "inherit" },
        });
        const inPoolData = await runPinnedFail("run-pool-hint-one", { outside: false, unattended: false });
        expect(inPoolData?.modelFailure).toMatchObject({
          availableProviders: [{ provider: "openai", label: "OpenAI" }],
        });
        expect(String(inPoolData?.error)).toContain("didn't answer in time");
        expect(String(inPoolData?.error)).not.toMatch(/Claude|Groq|other connected provider/i);

        // 3. Outsider turn in "Route test": leaks neither the pool name nor other providers in it.
        const outsiderData = await runPinnedFail("run-pool-hint-outsider", { outside: true, unattended: false });
        const outsiderFailure = outsiderData?.modelFailure as { availableProviders?: unknown[] } | undefined;
        expect(outsiderFailure?.availableProviders).toEqual([]);
        expect(String(outsiderData?.error)).not.toMatch(/Route test|OpenAI|Claude|add one to the pool/i);
      },
    );
  });
});

/**
 * A chain with only one entry: under the Model Router there is no separate
 * "fallbacks without a primary" shape -- the first chain entry IS the
 * primary, and runs on another model fall back into the chain.
 */
function makeFallbacksOnlyCfg(): PlayerOneConfig {
  seedRoutingDefaultChain(["openai/gpt-5.2"]);
  return {} as PlayerOneConfig;
}

function makeProviderFallbackCfg(provider: string): PlayerOneConfig {
  return makeCfg({
    agents: {
      defaults: {
        model: {
          primary: `${provider}/m1`,
          fallbacks: ["fallback/ok-model"],
        },
      },
    },
  });
}

async function withTempAuthStore<T>(store: AuthProfileStore, run: (tempDir: string) => Promise<T>): Promise<T> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-auth-"));
  saveAuthProfileStore(store, tempDir);
  try {
    return await run(tempDir);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function runWithStoredAuth(params: {
  cfg: PlayerOneConfig;
  store: AuthProfileStore;
  provider: string;
  run: (provider: string, model: string) => Promise<string>;
}) {
  return withTempAuthStore(params.store, async (tempDir) =>
    runWithModelFallback({
      cfg: params.cfg,
      provider: params.provider,
      model: "m1",
      agentDir: tempDir,
      run: params.run,
    }),
  );
}

async function expectFallsBackToHaiku(params: { provider: string; model: string; firstError: Error }) {
  const cfg = makeCfg();
  const run = vi.fn().mockRejectedValueOnce(params.firstError).mockResolvedValueOnce("ok");

  const result = await runWithModelFallback({
    cfg,
    provider: params.provider,
    model: params.model,
    run,
  });

  expect(result.result).toBe("ok");
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.[0]).toBe("anthropic");
  expect(run.mock.calls[1]?.[1]).toBe("claude-haiku-3-5");
}

function createOverrideFailureRun(params: {
  overrideProvider: string;
  overrideModel: string;
  fallbackProvider: string;
  fallbackModel: string;
  firstError: Error;
}) {
  return vi.fn().mockImplementation(async (provider, model) => {
    if (provider === params.overrideProvider && model === params.overrideModel) {
      throw params.firstError;
    }
    if (provider === params.fallbackProvider && model === params.fallbackModel) {
      return "ok";
    }
    throw new Error(`unexpected fallback candidate: ${provider}/${model}`);
  });
}

function makeSingleProviderStore(params: {
  provider: string;
  usageStat: NonNullable<AuthProfileStore["usageStats"]>[string];
}): AuthProfileStore {
  const profileId = `${params.provider}:default`;
  return {
    version: AUTH_STORE_VERSION,
    profiles: {
      [profileId]: {
        type: "api_key",
        provider: params.provider,
        key: "test-key",
      },
    },
    usageStats: {
      [profileId]: params.usageStat,
    },
  };
}

function createFallbackOnlyRun() {
  return vi.fn().mockImplementation(async (providerId, modelId) => {
    if (providerId === "fallback") {
      return "ok";
    }
    throw new Error(`unexpected provider: ${providerId}/${modelId}`);
  });
}

async function expectSkippedUnavailableProvider(params: {
  providerPrefix: string;
  usageStat: NonNullable<AuthProfileStore["usageStats"]>[string];
  expectedReason: string;
}) {
  const provider = `${params.providerPrefix}-${crypto.randomUUID()}`;
  const cfg = makeProviderFallbackCfg(provider);
  const primaryStore = makeSingleProviderStore({
    provider,
    usageStat: params.usageStat,
  });
  // Include fallback provider profile so the fallback is attempted (not skipped as no-profile).
  const store: AuthProfileStore = {
    ...primaryStore,
    profiles: {
      ...primaryStore.profiles,
      "fallback:default": {
        type: "api_key",
        provider: "fallback",
        key: "test-key",
      },
    },
  };
  const run = createFallbackOnlyRun();

  const result = await runWithStoredAuth({
    cfg,
    store,
    provider,
    run,
  });

  expect(result.result).toBe("ok");
  expect(run.mock.calls).toEqual([["fallback", "ok-model"]]);
  expect(result.attempts[0]?.reason).toBe(params.expectedReason);
}

// OpenAI 429 example shape: https://help.openai.com/en/articles/5955604-how-can-i-solve-429-too-many-requests-errors
const OPENAI_RATE_LIMIT_MESSAGE =
  "Rate limit reached for gpt-4.1-mini in organization org_test on requests per min. Limit: 3.000000 / min. Current: 3.000000 / min.";
// Anthropic overloaded_error example shape: https://docs.anthropic.com/en/api/errors
const ANTHROPIC_OVERLOADED_PAYLOAD =
  '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_test"}';
// Anthropic/OpenAI-compatible insufficient_quota payload under HTTP 400.
const INSUFFICIENT_QUOTA_PAYLOAD =
  '{"type":"error","error":{"type":"insufficient_quota","message":"Your account has insufficient quota balance to run this request."}}';
// Internal Player One compatibility marker, not a provider API contract.
const MODEL_COOLDOWN_MESSAGE = "model_cooldown: All credentials for model gpt-5 are cooling down";
// SDK/transport compatibility marker, not a provider API contract.
const CONNECTION_ERROR_MESSAGE = "Connection error.";

describe("runWithModelFallback", () => {
  it("keeps openai gpt-5.3 codex on the openai provider before running", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-5.4",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("openai", "gpt-5.4");
  });

  it("falls back on unrecognized errors when candidates remain", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockRejectedValueOnce(new Error("bad request")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
    });
    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0].error).toBe("bad request");
    expect(result.attempts[0].reason).toBe("unknown");
  });

  it("stops fallback before dispatch when the caller generation guard fails", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockRejectedValueOnce(new Error("first candidate failed"));
    const beforeCandidateDispatch = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("session generation changed"));

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        run,
        beforeCandidateDispatch,
      }),
    ).rejects.toThrow("session generation changed");

    expect(beforeCandidateDispatch).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("includes typed transition context when the caller requests it", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockRejectedValueOnce(new Error("bad request")).mockResolvedValueOnce("ok");

    await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: ["anthropic/claude-haiku-3-5"],
      includeFallbackTransition: true,
      run,
    });

    expect(run.mock.calls[1]).toEqual([
      "anthropic",
      "claude-haiku-3-5",
      {
        fallbackTransition: {
          fromProvider: "openai",
          fromModel: "gpt-4.1-mini",
          toProvider: "anthropic",
          toModel: "claude-haiku-3-5",
          reason: "Bad request",
          // The explainer rides the hop (operator, 2026-08-20): the walk so
          // far as rows, and the composed why.
          trace: [
            { ref: "openai/gpt-4.1-mini", outcome: "failed", reason: "unknown" },
            { ref: "anthropic/claude-haiku-3-5", outcome: "served" },
          ],
          why:
            "Why: openai/gpt-4.1-mini: failed. To: openai/gpt-4.1-mini → anthropic/claude-haiku-3-5 (serving). " +
            "What you can do: pick another model.",
          errors: [
            {
              ref: "openai/gpt-4.1-mini",
              reason: "unknown",
              text: "openai/gpt-4.1-mini: failed",
              cause: true,
            },
          ],
          remedy: "What you can do: pick another model.",
          attempt: 1,
        },
      },
    ]);
  });

  it("carries the whole walk on a multi-hop fallback: every failed candidate in order, then the one serving", async () => {
    const cfg = makeCfg();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("first down"))
      .mockRejectedValueOnce(new Error("second down"))
      .mockResolvedValueOnce("ok");

    await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: ["anthropic/claude-haiku-3-5", "google/gemini-2.5-flash"],
      includeFallbackTransition: true,
      // What the caller decided before the walk leads the trace (compile skips).
      priorTrace: [{ ref: "xai/grok-4.6", outcome: "skipped", reason: "operator_ignored" }],
      run,
    });

    expect(run.mock.calls[2]?.[2]?.fallbackTransition).toMatchObject({
      fromProvider: "anthropic",
      fromModel: "claude-haiku-3-5",
      toProvider: "google",
      toModel: "gemini-2.5-flash",
      attempt: 2,
      trace: [
        { ref: "xai/grok-4.6", outcome: "skipped", reason: "operator_ignored" },
        { ref: "openai/gpt-4.1-mini", outcome: "failed", reason: "unknown" },
        { ref: "anthropic/claude-haiku-3-5", outcome: "failed", reason: "unknown" },
        { ref: "google/gemini-2.5-flash", outcome: "served" },
      ],
      // WHY: the requested primary first, the other dispatched failure next, the
      // caller's incidental compile skip last; the remedy follows the failures.
      why:
        "Why: openai/gpt-4.1-mini: failed; anthropic/claude-haiku-3-5: failed; xai/grok-4.6: ignored by you. " +
        "To: xai/grok-4.6 → openai/gpt-4.1-mini → anthropic/claude-haiku-3-5 → google/gemini-2.5-flash (serving). What you can do: pick another model.",
    });
  });

  it("passes original unknown errors to onError during fallback", async () => {
    const cfg = makeCfg();
    const unknownError = new Error("provider misbehaved");
    const run = vi.fn().mockRejectedValueOnce(unknownError).mockResolvedValueOnce("ok");
    const onError = vi.fn();

    await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
      onError,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "gpt-4.1-mini",
      attempt: 1,
      total: 2,
    });
    expect(onError.mock.calls[0]?.[0]?.error).toBe(unknownError);
  });

  it("throws unrecognized error on last candidate", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockRejectedValueOnce(new Error("something weird"));

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        run,
        fallbacksOverride: [],
      }),
    ).rejects.toThrow("something weird");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("falls back on auth errors", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("nope"), { status: 401 }),
    });
  });

  it("falls back directly to configured primary when an override model fails", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5", "openrouter/deepseek-chat"],
          },
        },
      },
    });

    const run = createOverrideFailureRun({
      overrideProvider: "anthropic",
      overrideModel: "claude-opus-4-5",
      fallbackProvider: "openai",
      fallbackModel: "gpt-4.1-mini",
      firstError: Object.assign(new Error("unauthorized"), { status: 401 }),
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-4-5",
      run,
    });

    expect(result.result).toBe("ok");
    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-4.1-mini");
    expect(run.mock.calls).toEqual([
      ["anthropic", "claude-opus-4-5"],
      ["openai", "gpt-4.1-mini"],
    ]);
  });

  it("keeps configured fallback chain when current model is a configured fallback", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5", "openrouter/deepseek-chat"],
          },
        },
      },
    });

    const run = vi.fn().mockImplementation(async (provider: string, model: string) => {
      if (provider === "anthropic" && model === "claude-haiku-3-5") {
        throw Object.assign(new Error("rate-limited"), { status: 429 });
      }
      if (provider === "openrouter" && model === "openrouter/deepseek-chat") {
        return "ok";
      }
      throw new Error(`unexpected fallback candidate: ${provider}/${model}`);
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-haiku-3-5",
      run,
    });

    expect(result.result).toBe("ok");
    expect(result.provider).toBe("openrouter");
    expect(result.model).toBe("openrouter/deepseek-chat");
    expect(run.mock.calls).toEqual([
      ["anthropic", "claude-haiku-3-5"],
      ["openrouter", "openrouter/deepseek-chat"],
    ]);
  });

  it("treats normalized default refs as primary and keeps configured fallback chain", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    });

    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("nope"), { status: 401 }))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: " OpenAI ",
      model: "gpt-4.1-mini",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run.mock.calls).toEqual([
      ["openai", "gpt-4.1-mini"],
      ["anthropic", "claude-haiku-3-5"],
    ]);
  });

  it("falls back on transient HTTP 5xx errors", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error(
        "521 <!DOCTYPE html><html><head><title>Web server is down</title></head><body>Cloudflare</body></html>",
      ),
    });
  });

  it("falls back on 402 payment required", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("payment required"), { status: 402 }),
    });
  });

  it("falls back on billing errors", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error(
        "LLM request rejected: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      ),
    });
  });

  it("records 400 insufficient_quota payloads as billing during fallback", async () => {
    const cfg = makeCfg();
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error(INSUFFICIENT_QUOTA_PAYLOAD), { status: 400 }))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
    });

    expect(result.result).toBe("ok");
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]?.reason).toBe("billing");
  });

  it("falls back to configured primary for override credential validation errors", async () => {
    const cfg = makeCfg();
    const run = createOverrideFailureRun({
      overrideProvider: "anthropic",
      overrideModel: "claude-opus-4",
      fallbackProvider: "openai",
      fallbackModel: "gpt-4.1-mini",
      firstError: new Error('No credentials found for profile "anthropic:default".'),
    });

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-4",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run.mock.calls).toEqual([
      ["anthropic", "claude-opus-4"],
      ["openai", "gpt-4.1-mini"],
    ]);
  });

  it("falls back on unknown model errors", async () => {
    const cfg = makeCfg();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unknown model: anthropic/claude-opus-4-6"))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-4-6",
      run,
    });

    // Override model failed with model_not_found → falls back to configured primary.
    // (Same candidate-resolution path as other override-model failures.)
    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toBe("openai");
    expect(run.mock.calls[1]?.[1]).toBe("gpt-4.1-mini");
  });

  it("falls back on model not found errors", async () => {
    const cfg = makeCfg();
    const run = vi.fn().mockRejectedValueOnce(new Error("Model not found: openai/gpt-6")).mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-6",
      run,
    });

    // Override model failed with model_not_found → tries fallbacks first (same provider).
    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toBe("anthropic");
    expect(run.mock.calls[1]?.[1]).toBe("claude-haiku-3-5");
  });

  it("warns when falling back due to model_not_found", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cfg = makeCfg();
      const run = vi.fn().mockRejectedValueOnce(new Error("Model not found: openai/gpt-6")).mockResolvedValueOnce("ok");

      const result = await runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-6",
        run,
      });

      expect(result.result).toBe("ok");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Model "openai/gpt-6" not found'));
    } finally {
      warnSpy.mockRestore();
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it("sanitizes model identifiers in model_not_found warnings", async () => {
    setLoggerOverride({ level: "silent", consoleLevel: "warn" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cfg = makeCfg();
      const run = vi.fn().mockRejectedValueOnce(new Error("Model not found: openai/gpt-6")).mockResolvedValueOnce("ok");

      const result = await runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-6\u001B[31m\nspoof",
        run,
      });

      expect(result.result).toBe("ok");
      // The collapsed identifier ("gpt-6spoof": ESC sequence and newline gone)
      // is the sanitization proof -- a leaked raw identifier would not match.
      const warning = warnSpy.mock.calls
        .map((call) => call[0] as string)
        .find((value) => value.includes('Model "openai/gpt-6spoof" not found'));
      expect(warning).toContain('Model "openai/gpt-6spoof" not found');
      // The console transport colorizes the subsystem prefix and body (vitest
      // forces FORCE_COLOR), so strip SGR color sequences before the blanket
      // control-character assertions. Input sanitization is already proven by
      // the collapsed identifier above: a leaked raw "gpt-6\u001B[31m\nspoof"
      // would never match the found warning in the first place.
      // oxlint-disable-next-line no-control-regex -- the ANSI colour escape the logger emits is matched on purpose.
      const withoutLoggerColor = (warning ?? "").replace(/\u001B\[[0-9;]*m/g, "");
      expect(withoutLoggerColor).not.toContain("\u001B");
      expect(withoutLoggerColor).not.toContain("\n");
    } finally {
      warnSpy.mockRestore();
      setLoggerOverride(null);
      resetLogger();
    }
  });

  it("skips providers when all profiles are in cooldown", async () => {
    await expectSkippedUnavailableProvider({
      providerPrefix: "cooldown-test",
      usageStat: {
        cooldownUntil: Date.now() + 5 * 60_000,
      },
      expectedReason: "unknown",
    });
  });

  it("does not skip OpenRouter when legacy cooldown markers exist", async () => {
    const provider = "openrouter";
    const cfg = makeProviderFallbackCfg(provider);
    const store = makeSingleProviderStore({
      provider,
      usageStat: {
        cooldownUntil: Date.now() + 5 * 60_000,
        disabledUntil: Date.now() + 10 * 60_000,
        disabledReason: "billing",
      },
    });
    const run = vi.fn().mockImplementation(async (providerId) => {
      if (providerId === "openrouter") {
        return "ok";
      }
      throw new Error(`unexpected provider: ${providerId}`);
    });

    const result = await runWithStoredAuth({
      cfg,
      store,
      provider,
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toBe("openrouter");
    expect(result.attempts).toEqual([]);
  });

  it("propagates disabled reason when all profiles are unavailable", async () => {
    const now = Date.now();
    await expectSkippedUnavailableProvider({
      providerPrefix: "disabled-test",
      usageStat: {
        disabledUntil: now + 5 * 60_000,
        disabledReason: "billing",
        failureCounts: { rate_limit: 4 },
      },
      expectedReason: "billing",
    });
  });

  it("does not skip when any profile is available", async () => {
    const provider = `cooldown-mixed-${crypto.randomUUID()}`;
    const profileA = `${provider}:a`;
    const profileB = `${provider}:b`;

    const store: AuthProfileStore = {
      version: AUTH_STORE_VERSION,
      profiles: {
        [profileA]: {
          type: "api_key",
          provider,
          key: "key-a",
        },
        [profileB]: {
          type: "api_key",
          provider,
          key: "key-b",
        },
      },
      usageStats: {
        [profileA]: {
          cooldownUntil: Date.now() + 60_000,
        },
      },
    };

    const cfg = makeProviderFallbackCfg(provider);
    const run = vi.fn().mockImplementation(async (providerId) => {
      if (providerId === provider) {
        return "ok";
      }
      return "unexpected";
    });

    const result = await runWithStoredAuth({
      cfg,
      store,
      provider,
      run,
    });

    expect(result.result).toBe("ok");
    expect(run.mock.calls).toEqual([[provider, "m1"]]);
    expect(result.attempts).toEqual([]);
  });

  it("does not append configured primary when fallbacksOverride is set", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
          },
        },
      },
    });
    const run = vi.fn().mockImplementation(() => Promise.reject(Object.assign(new Error("nope"), { status: 401 })));

    await expect(
      runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-5",
        fallbacksOverride: ["anthropic/claude-haiku-3-5"],
        run,
      }),
    ).rejects.toThrow("All models failed");

    expect(run.mock.calls).toEqual([
      ["anthropic", "claude-opus-4-5"],
      ["anthropic", "claude-haiku-3-5"],
    ]);
  });

  it("uses fallbacksOverride instead of agents.defaults.model.fallbacks", async () => {
    const cfg = makeFallbacksOnlyCfg();

    const calls: Array<{ provider: string; model: string }> = [];

    const res = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-opus-4-5",
      fallbacksOverride: ["openai/gpt-4.1"],
      run: async (provider, model) => {
        calls.push({ provider, model });
        if (provider === "anthropic") {
          throw Object.assign(new Error("nope"), { status: 401 });
        }
        if (provider === "openai" && model === "gpt-4.1") {
          return "ok";
        }
        throw new Error(`unexpected candidate: ${provider}/${model}`);
      },
    });

    expect(res.result).toBe("ok");
    expect(calls).toEqual([
      { provider: "anthropic", model: "claude-opus-4-5" },
      { provider: "openai", model: "gpt-4.1" },
    ]);
  });

  it("treats an empty fallbacksOverride as disabling global fallbacks", async () => {
    const cfg = makeFallbacksOnlyCfg();

    const calls: Array<{ provider: string; model: string }> = [];

    await expect(
      runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-5",
        fallbacksOverride: [],
        run: async (provider, model) => {
          calls.push({ provider, model });
          throw new Error("primary failed");
        },
      }),
    ).rejects.toThrow("primary failed");

    expect(calls).toEqual([{ provider: "anthropic", model: "claude-opus-4-5" }]);
  });

  it("keeps explicit fallbacks reachable when models allowlist is present", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-sonnet-4",
            fallbacks: ["openai/gpt-4o", "ollama/llama-3"],
          },
          models: {
            "anthropic/claude-sonnet-4": {},
          },
        },
      },
    });
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { status: 429 }))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "anthropic",
      model: "claude-sonnet-4",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run.mock.calls).toEqual([
      ["anthropic", "claude-sonnet-4"],
      ["openai", "gpt-4o"],
    ]);
  });

  it("defaults provider/model when missing (regression #946)", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [],
          },
        },
      },
    });

    const calls: Array<{ provider: string; model: string }> = [];

    const result = await runWithModelFallback({
      cfg,
      provider: undefined as unknown as string,
      model: undefined as unknown as string,
      run: async (provider, model) => {
        calls.push({ provider, model });
        return "ok";
      },
    });

    expect(result.result).toBe("ok");
    expect(calls).toEqual([{ provider: "openai", model: "gpt-4.1-mini" }]);
  });

  it("falls back on missing API key errors", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error("No API key found for profile openai."),
    });
  });

  it("falls back on lowercase credential errors", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error("no api key found for profile openai"),
    });
  });

  it("falls back on documented OpenAI 429 rate limit responses", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error(OPENAI_RATE_LIMIT_MESSAGE), { status: 429 }),
    });
  });

  it("falls back on documented overloaded_error payloads", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error(ANTHROPIC_OVERLOADED_PAYLOAD),
    });
  });

  it("falls back on internal model cooldown markers", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error(MODEL_COOLDOWN_MESSAGE),
    });
  });

  it("falls back on compatibility connection error messages", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error(CONNECTION_ERROR_MESSAGE),
    });
  });

  it("falls back on timeout abort errors", async () => {
    const timeoutCause = Object.assign(new Error("request timed out"), { name: "TimeoutError" });
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("aborted"), { name: "AbortError", cause: timeoutCause }),
    });
  });

  it("falls back on abort errors with timeout reasons", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("aborted"), {
        name: "AbortError",
        reason: "deadline exceeded",
      }),
    });
  });

  it("falls back on abort errors with reason: abort", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("aborted"), {
        name: "AbortError",
        reason: "reason: abort",
      }),
    });
  });

  it("falls back on unhandled stop reason error responses", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: new Error("Unhandled stop reason: error"),
    });
  });

  it("falls back on abort errors with reason: error", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("aborted"), {
        name: "AbortError",
        reason: "reason: error",
      }),
    });
  });

  it("falls back when message says aborted but error is a timeout", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("request aborted"), { code: "ETIMEDOUT" }),
    });
  });

  it("falls back on ECONNREFUSED (local server down or remote unreachable)", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
        code: "ECONNREFUSED",
      }),
    });
  });

  it("falls back on ENETUNREACH (network disconnected)", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("connect ENETUNREACH"), { code: "ENETUNREACH" }),
    });
  });

  it("falls back on EHOSTUNREACH (host unreachable)", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("connect EHOSTUNREACH"), { code: "EHOSTUNREACH" }),
    });
  });

  it("falls back on EAI_AGAIN (DNS resolution failure)", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("getaddrinfo EAI_AGAIN api.openai.com"), {
        code: "EAI_AGAIN",
      }),
    });
  });

  it("falls back on ENETRESET (connection reset by network)", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("connect ENETRESET"), { code: "ENETRESET" }),
    });
  });

  it("falls back on provider abort errors with request-aborted messages", async () => {
    await expectFallsBackToHaiku({
      provider: "openai",
      model: "gpt-4.1-mini",
      firstError: Object.assign(new Error("Request was aborted"), { name: "AbortError" }),
    });
  });

  it("does not fall back on user aborts", async () => {
    const cfg = makeCfg();
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }))
      .mockResolvedValueOnce("ok");

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        run,
      }),
    ).rejects.toThrow("aborted");

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("appends the configured primary as a last fallback", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [],
          },
        },
      },
    });
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))
      .mockResolvedValueOnce("ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openrouter",
      model: "meta-llama/llama-3.3-70b:free",
      run,
    });

    expect(result.result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.provider).toBe("openai");
    expect(result.model).toBe("gpt-4.1-mini");
  });

  // Tests for Bug A fix: Model fallback with session overrides
  describe("fallback behavior with session model overrides", () => {
    it("allows fallbacks when session model differs from config within same provider", async () => {
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "google/gemini-2.5-flash"],
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("Rate limit exceeded")) // Session model fails
        .mockResolvedValueOnce("fallback success"); // First fallback succeeds

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-sonnet-4-20250514", // Different from config primary
        run,
      });

      expect(result.result).toBe("fallback success");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-20250514");
      expect(run).toHaveBeenNthCalledWith(2, "anthropic", "claude-sonnet-4-5"); // Fallback tried
    });

    it("allows fallbacks with model version differences within same provider", async () => {
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("Weekly quota exceeded"))
        .mockResolvedValueOnce("groq success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-5", // Version difference from config
        run,
      });

      expect(result.result).toBe("groq success");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(2, "groq", "llama-3.3-70b-versatile");
    });

    it("still skips fallbacks when using different provider than config", async () => {
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: [], // Empty fallbacks to match working pattern
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error('No credentials found for profile "openai:default".'))
        .mockResolvedValueOnce("config primary worked");

      const result = await runWithModelFallback({
        cfg,
        provider: "openai", // Different provider
        model: "gpt-4.1-mini",
        run,
      });

      // Cross-provider requests should skip configured fallbacks but still try configured primary
      expect(result.result).toBe("config primary worked");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "openai", "gpt-4.1-mini"); // Original request
      expect(run).toHaveBeenNthCalledWith(2, "anthropic", "claude-opus-4-6"); // Config primary as final fallback
    });

    it("uses fallbacks when session model exactly matches config primary", async () => {
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi.fn().mockRejectedValueOnce(new Error("Quota exceeded")).mockResolvedValueOnce("fallback worked");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6", // Exact match
        run,
      });

      expect(result.result).toBe("fallback worked");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(2, "groq", "llama-3.3-70b-versatile");
    });
  });

  // Tests for Bug B fix: Rate limit vs auth/billing cooldown distinction
  describe("fallback behavior with provider cooldowns", () => {
    // `alsoConnected` are providers that hold an account and are not cooling down. A fallback to a provider with
    // no account is not tried (the router counts only connected providers), so a test that walks on to one names it.
    async function makeAuthStoreWithCooldown(
      provider: string,
      reason: "rate_limit" | "overloaded" | "auth" | "billing",
      alsoConnected: string[] = [],
    ): Promise<{ store: AuthProfileStore; dir: string }> {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-test-"));
      const now = Date.now();
      const store: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: {
          [`${provider}:default`]: { type: "api_key", provider, key: "test-key" },
          ...Object.fromEntries(
            alsoConnected.map((other) => [
              `${other}:default`,
              { type: "api_key" as const, provider: other, key: "test-key" },
            ]),
          ),
        },
        usageStats: {
          [`${provider}:default`]:
            reason === "rate_limit" || reason === "overloaded"
              ? {
                  // Transient cooldown reasons are tracked through
                  // cooldownUntil and failureCounts, not disabledReason.
                  cooldownUntil: now + 300000,
                  failureCounts: { [reason]: 1 },
                }
              : {
                  // Auth/billing issues use disabledUntil
                  disabledUntil: now + 300000,
                  disabledReason: reason,
                },
        },
      };
      saveAuthProfileStore(store, tmpDir);
      return { store, dir: tmpDir };
    }

    it("attempts same-provider fallbacks during rate limit cooldown", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "rate_limit");
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi.fn().mockResolvedValueOnce("sonnet success"); // Fallback succeeds

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("sonnet success");
      expect(run).toHaveBeenCalledTimes(1); // Primary skipped, fallback attempted
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      });
    });

    it("attempts same-provider fallbacks during overloaded cooldown", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "overloaded");
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi.fn().mockResolvedValueOnce("sonnet success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("sonnet success");
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      });
    });

    it("skips same-provider models on auth cooldown but still tries a fallback provider that has an account", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "auth", ["groq"]);
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi.fn().mockResolvedValueOnce("groq success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("groq success");
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenNthCalledWith(1, "groq", "llama-3.3-70b-versatile");
    });

    it("skips same-provider models on billing cooldown but still tries a fallback provider that has an account", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "billing", ["groq"]);
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi.fn().mockResolvedValueOnce("groq success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("groq success");
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenNthCalledWith(1, "groq", "llama-3.3-70b-versatile");
    });

    it("tries cross-provider fallbacks when same provider has rate limit", async () => {
      // Anthropic in rate limit cooldown, Groq available
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-test-"));
      const store: AuthProfileStore = {
        version: AUTH_STORE_VERSION,
        profiles: {
          "anthropic:default": { type: "api_key", provider: "anthropic", key: "test-key" },
          "groq:default": { type: "api_key", provider: "groq", key: "test-key" },
        },
        usageStats: {
          "anthropic:default": {
            // Rate-limit reason is inferred from failureCounts for cooldown windows.
            cooldownUntil: Date.now() + 300000,
            failureCounts: { rate_limit: 2 },
          },
          // Groq not in cooldown
        },
      };
      saveAuthProfileStore(store, tmpDir);

      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("Still rate limited")) // Sonnet still fails
        .mockResolvedValueOnce("groq success"); // Groq works

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: tmpDir,
      });

      expect(result.result).toBe("groq success");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      }); // Rate limit allows attempt
      expect(run).toHaveBeenNthCalledWith(2, "groq", "llama-3.3-70b-versatile"); // Cross-provider works
    });

    it("limits cooldown probes to one per provider before moving to cross-provider fallback", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "rate_limit", ["groq"]);
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-3-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("Still rate limited")) // First same-provider probe fails
        .mockResolvedValueOnce("groq success"); // Next provider succeeds

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("groq success");
      // Primary is skipped, first same-provider fallback is probed, second same-provider fallback
      // is skipped (probe already attempted), then cross-provider fallback runs.
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      });
      expect(run).toHaveBeenNthCalledWith(2, "groq", "llama-3.3-70b-versatile");
    });

    it("does not consume transient probe slot when first same-provider probe fails with model_not_found", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "rate_limit");
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-3-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("Model not found: anthropic/claude-sonnet-4-5"))
        .mockResolvedValueOnce("haiku success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      expect(result.result).toBe("haiku success");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      });
      expect(run).toHaveBeenNthCalledWith(2, "anthropic", "claude-haiku-3-5", {
        allowTransientCooldownProbe: true,
      });
    });

    // #486 -- the behaviour the fix actually CHANGED, which until now was
    // pinned only in the abstract. Canon's `billing` row says a billing probe
    // does not consume the provider's one slot; the literal that ran said it
    // did, and the literal was the one in force. So before 6c515c91c this walk
    // stopped at Sonnet and left for Groq, having spent the probe on a failure
    // canon had already ruled non-consuming.
    //
    // The cooldown reason and the probe FAILURE reason are different axes and
    // the test needs both: the cooldown is `rate_limit`, which consumes, so the
    // same-provider skip (model-fallback.ts:1390) is armed and would fire --
    // while the probe fails `billing`, which does not, so the slot survives and
    // the skip has nothing to fire on. Cooling down on billing instead would
    // prove nothing: that skip short-circuits on the COOLDOWN reason before the
    // slot is ever consulted, and the test would pass with the fix reverted.
    it("does not consume the transient probe slot when the probe fails on billing (#486)", async () => {
      const { dir } = await makeAuthStoreWithCooldown("anthropic", "rate_limit");
      const cfg = makeCfg({
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-opus-4-6",
              fallbacks: ["anthropic/claude-sonnet-4-5", "anthropic/claude-haiku-3-5", "groq/llama-3.3-70b-versatile"],
            },
          },
        },
      });

      // A real 400 insufficient_quota body, so `billing` is reached through the
      // classifier the way a live failure reaches it, not asserted by hand.
      const run = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error(INSUFFICIENT_QUOTA_PAYLOAD), { status: 400 }))
        .mockResolvedValueOnce("haiku success");

      const result = await runWithModelFallback({
        cfg,
        provider: "anthropic",
        model: "claude-opus-4-6",
        run,
        agentDir: dir,
      });

      // The SECOND same-provider candidate is reached. With the slot spent this
      // is "groq success" instead, still after two calls -- so the call count
      // alone does not tell the two apart, and the identity of call 2 is the
      // whole assertion.
      expect(result.result).toBe("haiku success");
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, "anthropic", "claude-sonnet-4-5", {
        allowTransientCooldownProbe: true,
      });
      expect(run).toHaveBeenNthCalledWith(2, "anthropic", "claude-haiku-3-5", {
        allowTransientCooldownProbe: true,
      });
      // And the failure that bought nothing is still recorded as billing, so a
      // trace says why the slot was spared rather than leaving it unexplained.
      expect(result.attempts.some((attempt) => attempt.reason === "billing")).toBe(true);
    });
  });
});

describe("runWithImageModelFallback", () => {
  it("keeps explicit image fallbacks reachable when models allowlist is present", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          imageModel: {
            primary: "openai/gpt-image-1",
            fallbacks: ["google/gemini-2.5-flash-image-preview"],
          },
          models: {
            "openai/gpt-image-1": {},
          },
        },
      },
    });
    const run = vi.fn().mockRejectedValueOnce(new Error("rate limited")).mockResolvedValueOnce("ok");

    const result = await runWithImageModelFallback({
      cfg,
      kind: "image-description",
      run,
    });

    expect(result.result).toBe("ok");
    // Each call is told whether its model was chosen on purpose: these are the config's own, chosen by itself.
    expect(run.mock.calls).toEqual([
      ["openai", "gpt-image-1", { onPurpose: false }],
      ["google", "gemini-2.5-flash-image-preview", { onPurpose: false }],
    ]);
  });

  // Frank, 2026-11-15: a model turned off for one kind serves nothing there, the one a call names included.
  it("refuses a model turned off for the kind when the call names it, and runs nothing", async () => {
    // makeCfg seeds a fresh routing store, so the switch is written after it.
    const cfg = makeCfg();
    setModelSwitch("image-description", "openai/gpt-image-1", "off");
    const run = vi.fn().mockResolvedValue("ok");

    await expect(
      runWithImageModelFallback({ cfg, modelOverride: "openai/gpt-image-1", kind: "image-description", run }),
    ).rejects.toThrow("openai/gpt-image-1 is turned off for describing images");
    expect(run).not.toHaveBeenCalled();
  });

  it("passes over a model turned off for its kind and no other kind's: the next model serves", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          imageModel: { primary: "openai/gpt-image-1", fallbacks: ["google/gemini-2.5-flash-image-preview"] },
        },
      },
    });
    setModelSwitch("image-description", "openai/gpt-image-1", "off");
    const described = vi.fn().mockResolvedValue("ok");
    const result = await runWithImageModelFallback({ cfg, kind: "image-description", run: described });
    expect(result.result).toBe("ok");
    expect(described.mock.calls.map(([provider, model]) => `${provider}/${model}`)).toEqual([
      "google/gemini-2.5-flash-image-preview",
    ]);

    // Reading PDFs is another kind: the same model still serves it.
    const read = vi.fn().mockResolvedValue("ok");
    await runWithImageModelFallback({ cfg, modelOverride: "openai/gpt-image-1", kind: "pdf-reading", run: read });
    expect(read.mock.calls.map(([provider, model]) => `${provider}/${model}`)).toEqual(["openai/gpt-image-1"]);
  });
});

describe("isAnthropicBillingError", () => {
  it("does not false-positive on plain 'a 402' prose", () => {
    const samples = [
      "Use a 402 stainless bolt",
      "Book a 402 room",
      "There is a 402 near me",
      "The building at 402 Main Street",
    ];

    for (const sample of samples) {
      expect(isAnthropicBillingError(sample)).toBe(false);
    }
  });

  it("matches real 402 billing payload contexts including JSON keys", () => {
    const samples = [
      "HTTP 402 Payment Required",
      "status: 402",
      "error code 402",
      '{"status":402,"type":"error"}',
      '{"code":402,"message":"payment required"}',
      '{"error":{"code":402,"message":"billing hard limit reached"}}',
      "got a 402 from the API",
      "returned 402",
      "received a 402 response",
    ];

    for (const sample of samples) {
      expect(isAnthropicBillingError(sample)).toBe(true);
    }
  });
});

describe("standalone reason lines start with a capital (operator, 2026-08-21)", () => {
  it.each([
    { name: "no attempt", attempt: undefined, expected: "Selected model unavailable" },
    {
      name: "a classified reason code becomes words, capitalised",
      attempt: { reason: "rate_limit" },
      expected: "Rate limit",
    },
    {
      name: "a humanised provider error keeps its words, capitalised",
      attempt: { error: "rate limit exceeded for this key" },
      expected: "Rate limit exceeded for this key",
    },
    { name: "nothing known", attempt: {}, expected: "Error" },
  ])("$name", ({ attempt, expected }) => {
    expect(formatFallbackAttemptReason(attempt)).toBe(expected);
  });
});

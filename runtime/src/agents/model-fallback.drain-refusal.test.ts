// A draining gateway refuses a model after the walk skipped or tried others. The refusal is what ended the turn, so the
// card names the restart. Whether the queue may run the message again is a separate fact, and only the walk has it: true
// when it had started no model. Until 24 Dec 2026 the first model's reason won, and the message was never answered.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayDrainingError, markGatewayDraining, resetAllLanes } from "../process/command-queue.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles.js";
import { AUTH_STORE_VERSION } from "./auth-profiles/constants.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import { FailoverError } from "./failover-error.js";
import { isModelFallbackFailureError, type ModelFallbackFailureError } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { ModelSwitchRequest } from "./pi-embedded-runner/run/model-switch-seam.js";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "./test-helpers/model-fallback-config-fixture.js";

const KEPT = "Your message is kept. Arc will answer it when it is running again.";
const PARTWAY = "This turn stopped before it finished. Check what's already done before you try again.";
const SMALL_MODEL = "openai/gpt-4.1-mini";

let agentDir = "";

beforeEach(async () => {
  agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "drain-refusal-"));
  markGatewayDraining("restart");
});

afterEach(async () => {
  resetAllLanes();
  resetModelFallbackFixture();
  MODEL_CONTEXT_TOKEN_CACHE.delete(SMALL_MODEL);
  // The instance keeps one credential store: leave none of this file's accounts to the next test.
  saveAuthProfileStore({ version: AUTH_STORE_VERSION, profiles: {} });
  clearRuntimeAuthProfileStoreSnapshots();
  await fs.rm(agentDir, { recursive: true, force: true });
});

type Walk = Parameters<typeof runWithModelFallback>[0];

async function refusedWalk(params: Partial<Walk> & Pick<Walk, "run">): Promise<ModelFallbackFailureError> {
  const failure: unknown = await runWithModelFallback({
    cfg: makeConnectedModelFallbackCfg(),
    provider: "openai",
    model: "gpt-4.1-mini",
    fallbacksOverride: ["anthropic/claude-haiku-3-5"],
    isMessageHeld: () => true,
    ...params,
  }).catch((error: unknown) => error);
  if (!isModelFallbackFailureError(failure)) {
    throw new Error(`not a walk's failure: ${String(failure)}`);
  }
  expect(failure.reason).toBe("gateway_restarting");
  expect(failure.presentation.title).toBe("Arc is restarting");
  return failure;
}

describe("a walk that a draining gateway ends", () => {
  it("had run nothing when every model before was only skipped", async () => {
    const provider = `resting-${crypto.randomUUID()}`;
    const store: AuthProfileStore = {
      version: AUTH_STORE_VERSION,
      profiles: { [`${provider}:default`]: { type: "api_key", provider, key: "test-key" } },
      usageStats: {
        [`${provider}:default`]: {
          usageCooldownUntil: Date.now() + 24 * 60 * 60_000,
          usageCooldownReason: "weekly-limit",
        },
      },
      // In use and placed for chat, so resting is the only thing that keeps it out.
      arcUse: { [`${provider}:default`]: { allowed: true, by: "operator", at: "2026-12-24T07:00:00Z" } },
      accountPlace: { [`${provider}:default`]: "routable" },
    };
    saveAuthProfileStore(store, agentDir);
    const run = vi.fn().mockRejectedValue(new GatewayDrainingError());

    const failure = await refusedWalk({ provider, model: "m1", agentDir, run });

    // The resting model was never started, so the refused one is the only call.
    expect(run.mock.calls.map(([asked]) => asked)).toEqual(["anthropic"]);
    expect(failure.attempts).toHaveLength(2);
    expect(failure.attempts[0]?.reason).toBe("rate_limit");
    expect(failure.attempts[0]?.dispatched).toBeUndefined();
    expect(failure.attempts[1]).toMatchObject({ nothingRan: true, messageHeld: true });
    expect(failure.presentation.message).toContain(KEPT);
  });

  it.each([
    {
      before: "a model that failed",
      first: new FailoverError("the stream broke", { reason: "timeout", provider: "openai", model: "gpt-4.1-mini" }),
    },
    {
      // It leaves no attempt, so the refusal is the only one in the walk.
      before: "a model the agent switched away from in the middle of the turn",
      first: new ModelSwitchRequest({
        from: { provider: "openai", model: "gpt-4.1-mini" },
        target: { provider: "anthropic", model: "claude-haiku-3-5" },
      }),
    },
  ])("may have run something after $before", async ({ first }) => {
    const run = vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(new GatewayDrainingError());
    const isMessageHeld = vi.fn(() => true);

    const failure = await refusedWalk({ isMessageHeld, run });

    expect(run).toHaveBeenCalledTimes(2);
    expect(failure.attempts.at(-1)?.nothingRan).toBe(false);
    expect(failure.attempts.at(-1)).not.toHaveProperty("messageHeld");
    expect(isMessageHeld).not.toHaveBeenCalled();
    expect(failure.presentation.message).toContain(PARTWAY);
  });

  it("may have run something when the caller says so at the refusal", async () => {
    let written = false;
    const failure = await refusedWalk({
      turnAlreadyRan: () => written,
      // Refused from inside its own start, after the message was written.
      run: vi.fn(async () => {
        written = true;
        throw new GatewayDrainingError();
      }),
    });

    expect(failure.attempts).toHaveLength(1);
    expect(failure.attempts[0]?.nothingRan).toBe(false);
    expect(failure.presentation.message).toContain(PARTWAY);
  });

  it("had run nothing when the refusal met the compaction before the only model", async () => {
    MODEL_CONTEXT_TOKEN_CACHE.set(SMALL_MODEL, 32_000);
    const run = vi.fn();

    const failure = await refusedWalk({
      fallbacksOverride: [],
      sessionInputTokens: 32_000,
      getProjectedInputTokens: () => 32_000,
      activeCandidate: { provider: "openai", model: SMALL_MODEL },
      beforeUndersizedCandidate: vi.fn().mockRejectedValue(new GatewayDrainingError()),
      run,
    });

    expect(run).not.toHaveBeenCalled();
    expect(failure.attempts).toHaveLength(1);
    expect(failure.attempts[0]).toMatchObject({ reason: "gateway_restarting", nothingRan: true });
    expect(failure.presentation.message).toContain(KEPT);
  });
});

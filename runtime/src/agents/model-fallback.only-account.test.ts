/** A turn held to one account (`auth-profiles/held-account.ts`): the walk asks that account and model, and nothing else. */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import type { HeldAccount } from "./auth-profiles/held-account.js";
import type { AuthProfileStore, ProfileUsageStats } from "./auth-profiles/types.js";
import { FailoverError } from "./failover-error.js";
import { isModelFallbackFailureError } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

const NAMED = "anthropic:work";
const SIBLING = "anthropic:family";

function accounts(stats?: ProfileUsageStats): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [NAMED]: { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok: test fixture
      [SIBLING]: { type: "api_key", provider: "anthropic", key: "sk-b" }, // secret-scan-ok: test fixture
    },
    accountPlace: { [NAMED]: "routable", [SIBLING]: "routable" },
    ...(stats ? { usageStats: { [NAMED]: stats } } : {}),
  };
}

type Asked = { model: string; allowed: readonly string[] | undefined };

async function walk(params: { held: HeldAccount; stats?: ProfileUsageStats; fails?: boolean }) {
  const asked: Asked[] = [];
  const outcome = await withStateDirEnv("only-account-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(accounts(params.stats), agentDir);
    return runWithModelFallback({
      cfg: makeModelFallbackCfg({
        agents: { defaults: { model: { primary: "anthropic/claude-opus-5" } } },
      } as never),
      provider: "anthropic",
      model: "claude-opus-5",
      agentDir,
      primaryAllowedProfileIds: [params.held.profileId],
      onlyAccount: params.held,
      fallbacksOverride: [],
      run: async (provider, model, options) => {
        asked.push({ model: `${provider}/${model}`, allowed: options?.allowedProfileIds });
        if (params.fails) {
          throw new FailoverError("429", { reason: "rate_limit", provider, model, profileId: NAMED });
        }
        return "answered";
      },
    }).then(
      (result) => result.result,
      (error: unknown) => error,
    );
  });
  return { asked, outcome };
}

describe("a turn held to one account", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  const once = [{ model: "anthropic/claude-opus-5", allowed: [NAMED] }];

  it("asks the named account and hands the run no other", async () => {
    const { asked, outcome } = await walk({ held: { profileId: NAMED } });
    expect(outcome).toBe("answered");
    expect(asked).toEqual(once);
  });

  it("ends with the failure of that account, with nothing else asked", async () => {
    const { asked, outcome } = await walk({ held: { profileId: NAMED }, fails: true });
    expect(asked).toEqual(once);
    expect(isModelFallbackFailureError(outcome) || outcome instanceof FailoverError).toBe(true);
  });

  it("asks an account Arc paused itself only when it is told to", async () => {
    const stats = { cooldownUntil: Date.now() + 60_000, failureCounts: { unknown: 1 } };
    expect((await walk({ held: { profileId: NAMED }, stats })).asked).toEqual([]);
    expect((await walk({ held: { profileId: NAMED, evenPausedByArc: true }, stats })).asked).toEqual(once);
  });

  it("never asks an account at the provider's limit", async () => {
    const stats = { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "weekly-limit" };
    const { asked } = await walk({ held: { profileId: NAMED, evenPausedByArc: true }, stats });
    expect(asked).toEqual([]);
  });
});

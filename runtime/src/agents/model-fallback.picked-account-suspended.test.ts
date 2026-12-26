import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { FailoverError } from "./failover-error.js";
import { isModelFallbackFailureError } from "./model-fallback-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg, resetModelFallbackFixture } from "./test-helpers/model-fallback-config-fixture.js";

const HOUR = 60 * 60 * 1000;
const PICKED = "anthropic:work";
const MODEL = "claude-haiku-5-5";

type OutReason = "suspended" | "auth_permanent";
const out = (reason: OutReason) => ({
  disabledUntil: Date.now() + HOUR,
  disabledReason: reason,
});
const claudeKey = (displayName: string) => ({
  type: "api_key" as const,
  provider: "anthropic",
  key: "test-claude", // secret-scan-ok: inert fixture
  metadata: { displayName },
});

/**
 * A turn on an account that is out, suspended unless `own` says otherwise, with one fallback, which is at its limit.
 * With `others`, two more accounts of its provider are out for that reason, so theirs outweighs the picked one's.
 */
async function failedTurn(outside: boolean, opts: { own?: OutReason; others?: OutReason; pickedModel?: boolean } = {}) {
  return withStateDirEnv("picked-account-suspended-", async ({ stateDir }) => {
    const agentDir = path.join(stateDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          [PICKED]: claudeKey("Work"),
          ...(opts.others ? { "anthropic:home": claudeKey("Home"), "anthropic:spare": claudeKey("Spare") } : {}),
          "openai:key": { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok: inert fixture
        },
        accountPlace: {
          [PICKED]: "routable",
          "openai:key": "routable",
          ...(opts.others ? { "anthropic:home": "routable", "anthropic:spare": "routable" } : {}),
        },
        usageStats: {
          [PICKED]: out(opts.own ?? "suspended"),
          ...(opts.others ? { "anthropic:home": out(opts.others), "anthropic:spare": out(opts.others) } : {}),
        },
      },
      agentDir,
    );
    const run = vi.fn(async (provider: string, model: string): Promise<string> => {
      throw new FailoverError("rate limited", { reason: "rate_limit", provider, model });
    });
    const failure: unknown = await runWithModelFallback({
      cfg: makeModelFallbackCfg({ agents: { defaults: { model: { primary: `anthropic/${MODEL}` } } } } as never),
      provider: "anthropic",
      model: MODEL,
      agentDir,
      pickedModel: opts.pickedModel ?? true,
      namedProfileId: PICKED,
      fallbacksOverride: ["openai/gpt-5.5"],
      turnContext: { outside, unattended: false },
      run,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!isModelFallbackFailureError(failure)) {
      throw new Error("the turn should have ended with a failure card");
    }
    return { card: failure.presentation, asked: run.mock.calls.map(([provider]) => provider) };
  });
}

describe("a turn whose picked account is suspended", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  it("still asks the fallback, and names the picked account when nothing answers", async () => {
    const { card, asked } = await failedTurn(false);
    expect(asked).toEqual(["openai"]);
    expect(card.message).toContain("Work: Anthropic suspended this account. Signing in again won't help.");
    expect(card.noAnswer?.accounts).toMatchObject([{ name: "Work", reason: "suspended", fix: "appeal" }]);
    expect(card.message).not.toContain("model chain");
  });

  it("says the same when only the account is picked", async () => {
    const { card } = await failedTurn(false, { pickedModel: false });
    expect(card.message).toContain("Work: Anthropic suspended this account.");
  });

  it("gives a picked account whose sign-in failed that reason, when its provider's other accounts are suspended", async () => {
    const { card } = await failedTurn(false, { own: "auth_permanent", others: "suspended" });
    expect(card.message).toContain("Work: Anthropic doesn't accept this API key.");
    expect(card.message).toContain("Home: Anthropic suspended this account.");
    expect(card.noAnswer?.accounts[0]).toMatchObject({ profileId: PICKED, reason: "key_refused", fix: "replace_key" });
  });

  it("gives a suspended picked account that reason, when its provider's other accounts failed to sign in", async () => {
    const { card } = await failedTurn(false, { others: "auth_permanent" });
    expect(card.message).toContain("Work: Anthropic suspended this account.");
    expect(card.message).toContain("Home: Anthropic doesn't accept this API key.");
  });

  it("doesn't name the account to someone outside", async () => {
    const { card } = await failedTurn(true);
    expect(`${card.title} ${card.message} ${card.why}`).not.toContain("Work");
    expect(card.noAnswer).toBeUndefined();
  });
});

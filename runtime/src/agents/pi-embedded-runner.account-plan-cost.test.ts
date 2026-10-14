import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountPlanMetadata } from "../canon/account-plan.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  buildAssistant,
  harnessModelCost,
  installRefusingFetch,
  loadEmbeddedRunner,
  makeAttempt,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  seedLegacyModelRouting,
  withAgentWorkspace,
  ZERO_MODEL_COST,
} from "./test-helpers/embedded-rotation-harness.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

/**
 * The account-plan cost seam, through the embedded runner: each attempt is
 * handed a model priced for the account serving THAT attempt, so a turn that
 * fails over from an account on a plan to a per-token account of the same
 * provider is priced as the second, and the other way round.
 *
 * The provider is the fixture's priced provider with the plan switch
 * (runtime/test/fixtures/models/player-one-fixture-l5-plan.jsonc). The fixture is
 * installed from the runner's own module registry, after the harness resets
 * it, or the runner would read the bundled catalogue instead.
 */

const LISTED = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const originalFetch = globalThis.fetch;
let uninstallFixture: (() => void) | undefined;
let provider = "";
let modelId = "";

beforeAll(async () => {
  await loadEmbeddedRunner();
  const helpers = await import("../../test/helpers/models.js");
  uninstallFixture = helpers.installFixtureCatalogue();
  const plan = helpers.fixtureModel("plan-priced");
  provider = plan.provider;
  modelId = plan.id;
});

afterAll(() => {
  uninstallFixture?.();
});

beforeEach(() => {
  resetHarnessMocks();
  Object.assign(harnessModelCost, LISTED);
  globalThis.fetch = installRefusingFetch();
});

afterEach(() => {
  Object.assign(harnessModelCost, ZERO_MODEL_COST);
  globalThis.fetch = originalFetch;
});

function config(): PlayerOneConfig {
  return seedLegacyModelRouting({
    agents: { defaults: { model: { primary: `${provider}/${modelId}`, fallbacks: [] } } },
  } satisfies PlayerOneConfig);
}

async function writeStore(agentDir: string, accounts: Record<string, "on" | "off">) {
  const profiles: Record<string, unknown> = {};
  const usageStats: Record<string, { lastUsed: number }> = {};
  let order = 0;
  for (const [label, plan] of Object.entries(accounts)) {
    profiles[`${provider}:${label}`] = {
      type: "api_key",
      provider,
      key: `fixture-key-${label}`,
      metadata: accountPlanMetadata(plan === "on"),
    };
    order += 1;
    usageStats[`${provider}:${label}`] = { lastUsed: order };
  }
  await fs.writeFile(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles, usageStats }));
}

/** First attempt fails with a rate limit (the account rotates), the second answers. */
function rateLimitThenAnswer() {
  runEmbeddedAttemptMock
    .mockImplementationOnce(async (raw) => {
      (raw as { onTurnPersisted?: () => void }).onTurnPersisted?.();
      return makeAttempt({ lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "rate limit" }) });
    })
    .mockResolvedValueOnce(
      makeAttempt({
        assistantTexts: ["ok"],
        lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
      }),
    );
}

type AttemptSeen = { authProfileId?: string; model: { cost: Record<string, number> } };

async function runTurn(
  start: string,
  accounts: Record<string, "on" | "off">,
): Promise<{ attempts: AttemptSeen[]; accountPlan: true | undefined }> {
  return await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
    await writeStore(agentDir, accounts);
    rateLimitThenAnswer();
    const result = await runEmbeddedPiAgentInline({
      sessionId: "session:test",
      sessionKey: `agent:test:plan-cost-${start}`,
      sessionFile: path.join(workspaceDir, "session.jsonl"),
      workspaceDir,
      agentDir,
      config: config(),
      prompt: "hello",
      provider,
      model: modelId,
      authProfileId: `${provider}:${start}`,
      authProfileIdSource: "auto",
      timeoutMs: 5_000,
      runId: `run:plan-cost-${start}`,
    });
    return {
      attempts: runEmbeddedAttemptMock.mock.calls.map(([raw]) => raw as AttemptSeen),
      accountPlan: result.meta.agentMeta?.accountPlan,
    };
  });
}

describe("the embedded runner prices each attempt for the account serving it", () => {
  it("zeroes the plan account's attempt and prices the per-token account it fails over to", async () => {
    const { attempts, accountPlan } = await runTurn("flat", { flat: "on", metered: "off" });

    expect(attempts.map((a) => a.authProfileId)).toEqual([`${provider}:flat`, `${provider}:metered`]);
    expect(attempts[0].model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(attempts[1].model.cost).toEqual(LISTED);
    // The answer came from the per-token account, so the run is not a plan run.
    expect(accountPlan).toBeUndefined();
  });

  it("prices the per-token account, then zeroes the plan account it fails over to", async () => {
    const { attempts, accountPlan } = await runTurn("metered", { metered: "off", flat: "on" });

    expect(attempts.map((a) => a.authProfileId)).toEqual([`${provider}:metered`, `${provider}:flat`]);
    expect(attempts[0].model.cost).toEqual(LISTED);
    expect(attempts[1].model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    // The plan account answered: the run result says so, for the re-estimates.
    expect(accountPlan).toBe(true);
  });

  it("hands the attempt the listed price, for the compaction safeguard to price its own accounts from", async () => {
    const { attempts } = await runTurn("flat", { flat: "on", metered: "off" });

    for (const attempt of attempts) {
      expect((attempt as AttemptSeen & { listedModelCost?: unknown }).listedModelCost).toEqual(LISTED);
    }
  });
});

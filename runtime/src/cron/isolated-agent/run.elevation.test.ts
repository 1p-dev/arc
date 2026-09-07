/**
 * A scheduled run resolves elevation from the job's owner.
 *
 * Before this, `runCronIsolatedAgentTurn` passed no `bashElevated` at all, so
 * every scheduled run reached `exec` with the decision undefined: an agent's
 * own elevation default never applied and an explicit `elevated: true` was
 * refused as unresolved. A tenant reported it as "the isolated cron session
 * doesn't inherit host shell access".
 *
 * The grant is the operator's existing `tools.elevated.allowFrom` entry for the
 * owner's channel, so these pin both directions: the owner's identity carries
 * the decision in, and everything the owner cannot be read off stays exactly as
 * it was.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../agents/test-helpers/fast-coding-tools.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  logInfoMock,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const OWNER_SESSION_KEY = "agent:main:telegram:acct-1:direct:12345";

function makeConfig() {
  return {
    agents: {
      list: [{ id: "main", default: true }],
      defaults: { elevatedDefault: "full" as const },
    },
    tools: { elevated: { enabled: true, allowFrom: { telegram: ["12345"] } } },
  };
}

function makeParams(overrides?: { sessionKey?: string; elevated?: string }) {
  return {
    cfg: makeConfig(),
    deps: {} as never,
    job: {
      id: "elevation-job",
      name: "Elevation Job",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      sessionKey: overrides?.sessionKey ?? OWNER_SESSION_KEY,
      payload: {
        kind: "agentTurn",
        message: "run the backup",
        ...(overrides?.elevated ? { elevated: overrides.elevated } : {}),
      },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "run the backup",
    sessionKey: "cron:elevation-job",
  };
}

function lastElevationLog(): string {
  const line = logInfoMock.mock.calls.map((call) => String(call[0])).findLast((text) => text.includes("elevation"));
  return line ?? "";
}

describe("runCronIsolatedAgentTurn elevation", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "telegram",
      to: "12345",
      accountId: undefined,
      error: undefined,
    });
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      const result = await run(provider, model);
      return { result, provider, model, attempts: [] };
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("carries the owner's resolved elevation at the configured level", async () => {
    await runCronIsolatedAgentTurn(makeParams());

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    // `full` is the agent default, not something the job asked for: the owner's
    // allowFrom entry opens the gate, the agent's own default sets the level.
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.bashElevated).toEqual({
      enabled: true,
      allowed: true,
      defaultLevel: "full",
    });
    expect(lastElevationLog()).toContain("elevation full (owner telegram)");
  });

  it("resolves nothing when the job opts out, and nothing when the owner cannot be read", async () => {
    // The opt-out. Same config, same owner, one payload field.
    await runCronIsolatedAgentTurn(makeParams({ elevated: "off" }));
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.bashElevated).toBeUndefined();
    expect(lastElevationLog()).toContain('elevation unresolved (job elevated="off")');

    // A job bound to a main session names no person, so there is nobody to ask
    // the allow-list about. This is every scheduled run's behaviour before the
    // change, and it stays the behaviour whenever the owner is not identifiable.
    runEmbeddedPiAgentMock.mockClear();
    logInfoMock.mockClear();
    await runCronIsolatedAgentTurn(makeParams({ sessionKey: "agent:main:main" }));
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.bashElevated).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unresolved (no owner identity on the job)");
  });
});

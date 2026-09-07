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

type TestElevatedLevel = "off" | "on" | "ask" | "full";

function makeConfig(allowFrom?: Record<string, string[]>, elevatedDefault?: TestElevatedLevel | null) {
  // `null` means the key is absent, which is the tenant's own shape and the one
  // that falls through to the "on" default.
  const level = elevatedDefault === undefined ? "full" : elevatedDefault;
  return {
    agents: {
      list: [{ id: "main", default: true }],
      defaults: level === null ? {} : { elevatedDefault: level },
    },
    tools: { elevated: { enabled: true, allowFrom: allowFrom ?? { telegram: ["12345"] } } },
  };
}

function makeParams(overrides?: {
  sessionKey?: string;
  elevated?: string;
  allowFrom?: Record<string, string[]>;
  elevatedDefault?: TestElevatedLevel | null;
  createdBy?: { provider: string; senderId: string; accountId?: string };
}) {
  return {
    cfg: makeConfig(overrides?.allowFrom, overrides?.elevatedDefault),
    deps: {} as never,
    job: {
      id: "elevation-job",
      name: "Elevation Job",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      sessionKey: overrides?.sessionKey ?? OWNER_SESSION_KEY,
      ...(overrides?.createdBy ? { createdBy: overrides.createdBy } : {}),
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

function lastBashElevated() {
  return runEmbeddedPiAgentMock.mock.calls.at(-1)?.[0]?.bashElevated;
}

function nextCase() {
  runEmbeddedPiAgentMock.mockClear();
  logInfoMock.mockClear();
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
    // It is also the only level that reaches a scheduled run, being the only
    // one that runs without asking anybody -- the case above is the other side.
    expect(lastBashElevated()).toEqual({
      enabled: true,
      allowed: true,
      defaultLevel: "full",
    });
    expect(lastElevationLog()).toContain("elevation full (owner telegram, sessionKey)");
  });

  it("carries nothing when the owner's level asks, because a scheduled run cannot answer an approval", async () => {
    // The 0.3.205 tenant exactly: `allowFrom.webchat: ["*"]`, no
    // `elevatedDefault`, so the level falls through to `on`. `on` sends exec to
    // the approval channel, and a scheduled run's channel is a dashboard with
    // nobody in front of it: both runs answered "TASK FAILED ... a scheduled
    // run can't grant it" while the cards sat in the operator's dashboard. So
    // the owner resolves and the run still carries nothing.
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["*"] },
        elevatedDefault: null,
      }),
    );
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain(
      "elevation unelevated (owner webchat, dashboard; level on needs an approval nobody can answer)",
    );

    // `ask` is the same instruction in the other spelling, and reads the same.
    nextCase();
    await runCronIsolatedAgentTurn(makeParams({ elevatedDefault: "ask" }));
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain(
      "elevation unelevated (owner telegram, sessionKey; level ask needs an approval nobody can answer)",
    );

    // A level of `off` is not an approval, it is a no, and it says so.
    nextCase();
    await runCronIsolatedAgentTurn(makeParams({ elevatedDefault: "off" }));
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unelevated (owner telegram, sessionKey; level off)");
  });

  it("resolves nothing when the job opts out, and nothing when the owner cannot be read", async () => {
    // The opt-out. Same config, same owner, one payload field.
    await runCronIsolatedAgentTurn(makeParams({ elevated: "off" }));
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain('elevation unresolved (job elevated="off")');

    // A subagent key names no person and no channel at all, so there is nobody
    // to ask the allow-list about. This is every scheduled run's behaviour
    // before the change, and it stays the behaviour whenever the owner is not
    // identifiable.
    nextCase();
    await runCronIsolatedAgentTurn(makeParams({ sessionKey: "agent:main:subagent:worker-1" }));
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unresolved (no owner identity on the job)");

    // A dashboard job names the webchat channel but no sender. Without a
    // wildcard the allow-list has nobody to match, so it stays unresolved
    // rather than reading as a refusal of somebody.
    nextCase();
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["client:abc"] },
      }),
    );
    expect(lastBashElevated()).toBeUndefined();
    expect(lastElevationLog()).toContain("elevation unresolved (dashboard job: no sender and no webchat wildcard)");
  });

  it("resolves a dashboard job through the webchat wildcard, and through createdBy when there is no wildcard", async () => {
    // The tenant's shape: instances are provisioned with
    // tools.elevated {enabled: true, allowFrom: {webchat: ["*"]}}, and a job
    // created in the web UI carries a dashboard session key. The wildcard is an
    // explicit "anyone on this channel", which is the one entry a sender-less
    // identity can answer.
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["*"] },
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain("elevation full (owner webchat, dashboard)");

    // A hardened instance that named its dashboard client instead of writing a
    // wildcard. The sender only exists because the creating turn stamped it.
    nextCase();
    await runCronIsolatedAgentTurn(
      makeParams({
        sessionKey: "agent:main:dashboard:07cdf482-1874-414d-b894-9d999809077f",
        allowFrom: { webchat: ["client:abc"] },
        createdBy: { provider: "webchat", senderId: "client:abc" },
      }),
    );
    expect(lastBashElevated()).toEqual({ enabled: true, allowed: true, defaultLevel: "full" });
    expect(lastElevationLog()).toContain("elevation full (owner webchat, createdBy)");
  });
});

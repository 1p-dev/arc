import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const CHAT_KEY = "agent:main:aa:43a9ee85-a7f2-4a0b-bb1d-f10007a2db21";

function makeParams(sessionTarget: string, sessionKey: string) {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "steering-closure",
      name: "Steering closure",
      schedule: { kind: "at", at: "2026-10-16T08:32:30.000Z" },
      sessionTarget,
      payload: { kind: "agentTurn", message: "reply with the pong", timeoutSeconds: 60 },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "reply with the pong",
    sessionKey,
  };
}

function closedToSteering(): unknown {
  expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
  return runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.closedToSteering;
}

describe("runCronIsolatedAgentTurn steering closure", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "webchat",
      to: undefined,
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

  it("closes a run bound to an existing chat to mid-turn messages", async () => {
    // The 2026-10-16 shakedown: job 12d7abaa fired into its chat, answered in
    // 12 s, then took a teammate's reply mid-turn and worked on it until the
    // job's 60 s timeout cut the run off and recorded the job as failed.
    // `current` is stored as `session:<the chat's key>` when the job is made.
    await runCronIsolatedAgentTurn(makeParams(`session:${CHAT_KEY}`, CHAT_KEY));

    expect(closedToSteering()).toBe("scheduled-task");
  });

  it("leaves an isolated run open, so its own subagents can still report into it", async () => {
    await runCronIsolatedAgentTurn(makeParams("isolated", "cron:steering-closure"));

    expect(closedToSteering()).toBeUndefined();
  });
});

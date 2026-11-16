import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readRunOperatorText, type RunOperatorWords } from "../../agents/run-operator-text.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
} from "./run.test-harness.js";

/**
 * A scheduled job's run holds the job's own words for an agent's choice of a
 * model outside routing only when the operator wrote the job (`writtenBy`,
 * cron/written-by.ts), and lets them go when the run ends.
 */

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const MESSAGE = "Review the day's merges on openai/gpt-6-sol.";

function makeJob(writtenBy?: "operator") {
  return {
    id: "nightly",
    name: "Nightly review",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: MESSAGE },
    delivery: { mode: "none" },
    agentId: "main",
    ...(writtenBy ? { writtenBy } : {}),
  } as never;
}

async function wordsHeldDuringRun(job: never): Promise<{ during?: RunOperatorWords; runId?: string }> {
  const seen: { during?: RunOperatorWords; runId?: string } = {};
  runEmbeddedPiAgentMock.mockImplementation(async (params: { runId?: string }) => {
    seen.runId = params.runId;
    seen.during = readRunOperatorText(params.runId);
    return { payloads: [{ text: "done" }], meta: { agentMeta: { usage: { input: 1, output: 1 } } } };
  });
  await runCronIsolatedAgentTurn({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job,
    message: MESSAGE,
    sessionKey: "cron:nightly",
  });
  return seen;
}

describe("a scheduled job's run and the operator's words", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    resolveDeliveryTargetMock.mockResolvedValue({ channel: "telegram", to: "123", accountId: undefined });
    mockRunCronFallbackPassthrough();
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("holds the words of a job the operator wrote for its run, and lets them go after", async () => {
    const seen = await wordsHeldDuringRun(makeJob("operator"));
    expect(seen.during).toEqual({
      text: MESSAGE,
      where: `the operator's scheduled job "Nightly review" this turn runs`,
    });
    expect(readRunOperatorText(seen.runId)).toBeUndefined();
  });

  it("holds nothing for a job bound to a chat, whose session id another job on that chat shares", async () => {
    const seen = await wordsHeldDuringRun({
      ...(makeJob("operator") as object),
      sessionTarget: "session:agent:main:dashboard:chat-1",
    } as never);
    expect(seen.runId).toBeTruthy();
    expect(seen.during).toBeUndefined();
  });

  it("holds nothing for a job an agent made or changed: it carries no stamp", async () => {
    const seen = await wordsHeldDuringRun(makeJob());
    expect(seen.runId).toBeTruthy();
    expect(seen.during).toBeUndefined();
  });
});

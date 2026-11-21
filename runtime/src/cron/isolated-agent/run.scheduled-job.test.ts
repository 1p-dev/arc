/**
 * A scheduled job's run carries its job (`sessions/turn-scheduled-jobs.ts`),
 * whatever session it runs in, and a webhook's run carries none: what the run
 * sends a coding harness is judged by the job's maker (the review of lane G,
 * d367ebbc29, N1).
 */

import { describe, expect, it } from "vitest";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedPiAgentMock, runWithModelFallbackMock } from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function mockSuccessfulModelFallback() {
  runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
    await run(provider, model);
    return { result: { payloads: [{ text: "ok" }], meta: {} }, provider, model, attempts: [] };
  });
}

describe("runCronIsolatedAgentTurn: the job a run carries", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("hands the scheduler's run its job, for a job bound to a chat", async () => {
    mockSuccessfulModelFallback();
    const job = makeIsolatedAgentTurnJob({ id: "job-bound", sessionTarget: "session:agent:main:main" });
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job, sessionKey: "agent:main:main" }));
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]).toMatchObject({ scheduledJobs: ["job-bound"] });
  });

  // The review of lane G (eddd3a0a5b), G2: a job a scheduled turn made carries that turn's jobs after its own.
  it("hands the run the jobs the job descends from, after the job itself", async () => {
    mockSuccessfulModelFallback();
    const job = makeIsolatedAgentTurnJob({ id: "job-made", parentJobs: ["job-w"] });
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ job }));
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]).toMatchObject({ scheduledJobs: ["job-made", "job-w"] });
  });

  it("hands a webhook's run none", async () => {
    mockSuccessfulModelFallback();
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams({ messageOrigin: "hook" }));
    expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]).not.toHaveProperty("scheduledJobs");
  });
});

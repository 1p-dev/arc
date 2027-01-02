import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../service.test-harness.js";
import {
  clearFastTestEnv,
  countActiveDescendantRunsMock,
  listDescendantRunsForRequesterMock,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  pickLastNonEmptyTextFromPayloadsMock,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const agentEvents = await import("../../infra/agent-events.js");
const actualAgentEvents =
  await vi.importActual<typeof import("../../infra/agent-events.js")>("../../infra/agent-events.js");

const CHAT_KEY = "agent:main:dashboard:8f73f5b2-59c4-4c62-a2a0-7f0b1812b311";

function makeParams(overrides?: { id?: string; messageOrigin?: "hook" }) {
  const id = overrides?.id ?? "job-a";
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id,
      name: id,
      schedule: { kind: "every", everyMs: 60_000, anchorMs: Date.now() - 60_000 },
      sessionTarget: `session:${CHAT_KEY}`,
      payload: { kind: "agentTurn", message: `run ${id}`, timeoutSeconds: 120 },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: `run ${id}`,
    sessionKey: CHAT_KEY,
    ...(overrides?.messageOrigin ? { messageOrigin: overrides.messageOrigin } : {}),
  };
}

describe("runCronIsolatedAgentTurn cronJobId attribution on shared chats", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    agentEvents.resetAgentRunContextForTest();
    vi.mocked(agentEvents.registerAgentRunContext).mockImplementation(actualAgentEvents.registerAgentRunContext);
    countActiveDescendantRunsMock.mockReturnValue(0);
    listDescendantRunsForRequesterMock.mockReturnValue([]);
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "webchat",
      to: undefined,
      accountId: undefined,
      error: undefined,
    });
  });

  afterEach(() => {
    agentEvents.resetAgentRunContextForTest();
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("control: registers cronJobId when a single job runs alone on the chat", async () => {
    let seen: string | undefined;
    runEmbeddedPiAgentMock.mockImplementation(async (params: { runId: string }) => {
      seen = agentEvents.getAgentRunContext(params.runId)?.cronJobId;
      return { payloads: [{ text: "done" }], meta: { durationMs: 10 } };
    });

    await runCronIsolatedAgentTurn(makeParams({ id: "job-solo" }));
    expect(seen).toBe("job-solo");
  });

  it("clears cronJobId when two jobs enter concurrently on the same existing chat", async () => {
    const firstEntered = createDeferred<void>();
    const secondEntered = createDeferred<void>();
    const releaseRuns = createDeferred<void>();
    const seenAtStart: Array<{ prompt: string; cronJobId: string | undefined }> = [];

    let callCount = 0;
    runEmbeddedPiAgentMock.mockImplementation(async (params: { runId: string; prompt: string }) => {
      callCount += 1;
      if (callCount === 1) {
        firstEntered.resolve();
        await secondEntered.promise;
        seenAtStart.push({
          prompt: params.prompt,
          cronJobId: agentEvents.getAgentRunContext(params.runId)?.cronJobId,
        });
        await releaseRuns.promise;
      } else {
        seenAtStart.push({
          prompt: params.prompt,
          cronJobId: agentEvents.getAgentRunContext(params.runId)?.cronJobId,
        });
        secondEntered.resolve();
        await releaseRuns.promise;
      }
      return { payloads: [{ text: "done" }], meta: { durationMs: 10 } };
    });

    const p1 = runCronIsolatedAgentTurn(makeParams({ id: "job-a" }));
    await firstEntered.promise;
    const p2 = runCronIsolatedAgentTurn(makeParams({ id: "job-b" }));
    await secondEntered.promise;
    releaseRuns.resolve();
    await Promise.all([p1, p2]);

    expect(seenAtStart).toHaveLength(2);
    expect(seenAtStart[0]?.cronJobId).toBeUndefined();
    expect(seenAtStart[1]?.cronJobId).toBeUndefined();
  });

  it("clears cronJobId when a hook turn and a cron job share the same existing chat", async () => {
    const firstEntered = createDeferred<void>();
    const secondEntered = createDeferred<void>();
    const releaseRuns = createDeferred<void>();
    const seen: Array<string | undefined> = [];

    let callCount = 0;
    runEmbeddedPiAgentMock.mockImplementation(async (params: { runId: string }) => {
      callCount += 1;
      if (callCount === 1) {
        firstEntered.resolve();
        await secondEntered.promise;
        seen.push(agentEvents.getAgentRunContext(params.runId)?.cronJobId);
        await releaseRuns.promise;
      } else {
        seen.push(agentEvents.getAgentRunContext(params.runId)?.cronJobId);
        secondEntered.resolve();
        await releaseRuns.promise;
      }
      return { payloads: [{ text: "done" }], meta: { durationMs: 10 } };
    });

    const p1 = runCronIsolatedAgentTurn(makeParams({ id: "job-a" }));
    await firstEntered.promise;
    const p2 = runCronIsolatedAgentTurn(makeParams({ id: "hook-1", messageOrigin: "hook" }));
    await secondEntered.promise;
    releaseRuns.resolve();
    await Promise.all([p1, p2]);

    expect(seen).toEqual([undefined, undefined]);
  });

  it("re-registers cronJobId on an interim-ack follow-up turn after lifecycle end clears run context", async () => {
    pickLastNonEmptyTextFromPayloadsMock.mockImplementation(
      (payloads?: Array<{ text?: string }>) => payloads?.at(-1)?.text,
    );
    const seen: Array<string | undefined> = [];
    let callCount = 0;
    runEmbeddedPiAgentMock.mockImplementation(async (params: { runId: string }) => {
      callCount += 1;
      seen.push(agentEvents.getAgentRunContext(params.runId)?.cronJobId);
      if (callCount === 1) {
        // Simulate server-chat clearing runContext when the interim turn emits lifecycle: end.
        agentEvents.clearAgentRunContext(params.runId);
        return { payloads: [{ text: "On it, checking now." }], meta: { durationMs: 10 } };
      }
      return { payloads: [{ text: "Finished the check." }], meta: { durationMs: 10 } };
    });

    await runCronIsolatedAgentTurn(makeParams({ id: "job-interim" }));
    expect(seen).toEqual(["job-interim", "job-interim"]);
  });
});

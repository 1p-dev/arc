import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearFastTestEnv,
  isCliProviderMock,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runCliAgentMock,
  runEmbeddedPiAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function makeParams(onActed: () => void) {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "acted-run",
      name: "Send invoices",
      schedule: { kind: "at", at: "2026-11-27T00:26:25.000Z" },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "send the invoices" },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "send the invoices",
    sessionKey: "cron:acted-run",
    onActed,
  };
}

type ToolStart = { name: string; onlyReads: boolean };

function embeddedRunCalling(calls: ToolStart[]) {
  runEmbeddedPiAgentMock.mockImplementation(
    async (params: { onAgentEvent?: (event: { stream: string; data: Record<string, unknown> }) => void }) => {
      for (const call of calls) {
        params.onAgentEvent?.({ stream: "tool", data: { phase: "start", toolCallId: call.name, ...call } });
      }
      return { payloads: [{ text: "done" }], meta: { durationMs: 10 } };
    },
  );
}

// The run tells the scheduler the first time it may have changed something, so a one-time job that fails afterwards
// is not run again.
describe("runCronIsolatedAgentTurn's onActed", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({ channel: "webchat", to: undefined, accountId: undefined });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("is called once when a tool that may change something starts", async () => {
    embeddedRunCalling([
      { name: "read", onlyReads: true },
      { name: "write", onlyReads: false },
      { name: "message", onlyReads: false },
    ]);
    const onActed = vi.fn();
    await runCronIsolatedAgentTurn(makeParams(onActed));
    expect(onActed).toHaveBeenCalledTimes(1);
  });

  it("is not called when every tool only read", async () => {
    embeddedRunCalling([
      { name: "read", onlyReads: true },
      { name: "web_search", onlyReads: true },
    ]);
    const onActed = vi.fn();
    await runCronIsolatedAgentTurn(makeParams(onActed));
    expect(onActed).not.toHaveBeenCalled();
  });

  it("is called for a command-line backend's run, whose tools are not seen", async () => {
    isCliProviderMock.mockReturnValue(true);
    runCliAgentMock.mockResolvedValue({ payloads: [{ text: "done" }], meta: { durationMs: 10 } });
    const onActed = vi.fn();
    await runCronIsolatedAgentTurn(makeParams(onActed));
    expect(runCliAgentMock).toHaveBeenCalled();
    expect(onActed).toHaveBeenCalledTimes(1);
  });
});

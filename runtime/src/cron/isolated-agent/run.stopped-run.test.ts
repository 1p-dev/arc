import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onAgentEvent } from "../../infra/agent-events.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const CHAT_KEY = "agent:main:dashboard:aeb8919c-8283-4549-9d9f-0b1f608adcf1";

function makeParams() {
  return {
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    deps: {} as never,
    job: {
      id: "stopped-run",
      name: "Stopped run",
      schedule: { kind: "at", at: "2026-11-27T00:26:25.000Z" },
      sessionTarget: `session:${CHAT_KEY}`,
      payload: { kind: "agentTurn", message: "run sleep 40, then reply done", timeoutSeconds: 120 },
      delivery: { mode: "none" },
      agentId: "main",
    } as never,
    message: "run sleep 40, then reply done",
    sessionKey: CHAT_KEY,
  };
}

/**
 * T-0133da574a66: on mai at 00:26:40 on 27 Nov 2026, a scheduled run in a chat that the operator's message stopped
 * (`abortEmbeddedPiRunFor`, the run's own handle) ended its turn with "LLM request failed" and model switches: the
 * run came back stopped, with no answer, and this path took that for a failed request. A stopped run ends as a
 * stopped turn ends, as Stop's does in an ordinary turn.
 */
describe("runCronIsolatedAgentTurn when its run is stopped from outside", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    // The run's own result reaches the cron path, as on mai.
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({
      channel: "webchat",
      to: undefined,
      accountId: undefined,
      error: undefined,
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  async function lifecycleOf(meta: Record<string, unknown>, payloads: unknown[] = []) {
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads, meta: { durationMs: 9_000, ...meta } });
    const seen: Array<{ data?: Record<string, unknown> }> = [];
    const stop = onAgentEvent((event) => {
      if (event.stream === "lifecycle") {
        seen.push(event as { data?: Record<string, unknown> });
      }
    });
    try {
      await runCronIsolatedAgentTurn(makeParams());
    } finally {
      stop();
    }
    return seen.map((event) => event.data ?? {});
  }

  it("ends its turn, marked stopped, never as a failed request", async () => {
    const phases = await lifecycleOf({ aborted: true });
    const last = phases.at(-1);
    expect(last).toMatchObject({ phase: "end", aborted: true });
    expect(phases.some((data) => data.phase === "error")).toBe(false);
  });

  it("CONTROL: a run that came back failed and was not stopped is still a failed request", async () => {
    const phases = await lifecycleOf({}, [{ text: "LLM request failed.", isError: true }]);
    expect(phases.at(-1)).toMatchObject({ phase: "error" });
  });
});

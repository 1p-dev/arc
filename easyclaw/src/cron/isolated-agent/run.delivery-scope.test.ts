import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  mockRunCronFallbackPassthrough,
  resetRunCronIsolatedAgentTurnHarness,
  resolveCronDeliveryPlanMock,
  resolveDeliveryTargetMock,
  restoreFastTestEnv,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

function makeParams(sessionKey?: string) {
  return {
    cfg: {},
    deps: {} as never,
    job: {
      id: "delivery-scope",
      name: "Delivery Scope",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      payload: { kind: "agentTurn", message: "summarise the week" },
      delivery: { mode: "announce" },
      ...(sessionKey ? { sessionKey } : {}),
    } as never,
    message: "summarise the week",
    sessionKey: "cron:delivery-scope",
  };
}

describe("cron delivery target scope", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    previousFastTestEnv = clearFastTestEnv();
    resetRunCronIsolatedAgentTurnHarness();
    mockRunCronFallbackPassthrough();
    resolveDeliveryTargetMock.mockResolvedValue({
      ok: true,
      channel: "telegram",
      to: "123",
      accountId: undefined,
      error: undefined,
    });
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("confines a task that named no target to the conversation it is bound to", async () => {
    // #532: without this the resolver falls back to the agent's main session,
    // and a private answer is posted into whichever conversation it last used.
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "last",
      source: "delivery",
    });

    await runCronIsolatedAgentTurn(makeParams("agent:main:telegram:7"));

    expect(resolveDeliveryTargetMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        implicitTargetScope: "bound-session",
        sessionKey: "agent:main:telegram:7",
      }),
    );
  });

  it("leaves a named target to resolve the ordinary way", async () => {
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: true,
      mode: "announce",
      channel: "telegram",
      to: "123",
      source: "delivery",
    });

    await runCronIsolatedAgentTurn(makeParams());

    expect(resolveDeliveryTargetMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ implicitTargetScope: "any-recent-conversation" }),
    );
  });

  it("does not resolve a target at all when no delivery was requested", async () => {
    // A chat-created task: its answer is the chat transcript, so dispatch is
    // never asked to deliver and the run is never failed for it (#482).
    resolveCronDeliveryPlanMock.mockReturnValue({
      requested: false,
      mode: "none",
      source: "payload",
    });

    await runCronIsolatedAgentTurn(makeParams("agent:main:webchat:abc"));

    expect(resolveDeliveryTargetMock).not.toHaveBeenCalled();
  });
});

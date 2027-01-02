import { afterEach, describe, expect, it, vi } from "vitest";
import { resumeHeldMessage } from "../acp/runtime/resume-held.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { startHarnessRestartRelay } from "./acp-restart-relay.js";
import { RESTART_BEFORE_SESSION_LEAD, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

const delivered = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: unknown) => ({ deliveryId: "d-9", status: "queued" as const })),
}));
vi.mock("./session-input/system-delivery.js", () => ({
  deliverSystemSessionInput: delivered.deliver,
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

/**
 * Roll 55 on mai: a gateway restart cut a harness's turn, its resume failed,
 * and its manager was never told: the relay that would have told it died with
 * the old process. A restart's resume gets the relay again, and says so.
 */

const HARNESS = "agent:claude:acp:h-1";
const MANAGER = "agent:main:aa:manager-1";

describe("a harness turn resumed after a gateway restart", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 25 Nov 2026: the relay said "its work so far are kept" after a resume that had lost the session. A held session's
  // failure says itself what is kept, so the relay adds nothing of its own.
  it("passes a held session's failure on as it is, with no line of its own about what is kept", () => {
    const deliver = vi.fn(async (_params: unknown) => ({ deliveryId: "d-2", status: "queued" as const }));
    const relay = startAcpSpawnParentStreamRelay({
      runId: "resume-run-held",
      parentSessionKey: MANAGER,
      childSessionKey: HARNESS,
      agentId: "claude",
      afterGatewayRestart: true,
      deps: { deliverSystemSessionInput: deliver },
    });
    emitAgentEvent({
      runId: "resume-run-held",
      stream: "lifecycle",
      data: { phase: "error", error: resumeHeldMessage("workstation1-wsl is not connected now") },
    });
    const [sent] = deliver.mock.calls.at(0) ?? [];
    const text = (sent as { input: { text: string } }).input.text;
    expect(text).toContain("its harness session is held because it could not be resumed");
    expect(text).toContain(`Check its chat (${HARNESS}) for the error`);
    expect(text).not.toContain("workstation1-wsl is not connected now");
    expect(text).not.toContain("Its chat and its work so far are kept");
    relay.dispose();
  });

  it("tells the harness's manager when the resume fails, naming the restart", () => {
    const deliver = vi.fn(async (_params: unknown) => ({ deliveryId: "d-1", status: "queued" as const }));
    const relay = startAcpSpawnParentStreamRelay({
      runId: "resume-run-1",
      parentSessionKey: MANAGER,
      childSessionKey: HARNESS,
      agentId: "lc-harness-55b",
      afterGatewayRestart: true,
      deps: { deliverSystemSessionInput: deliver },
    });

    emitAgentEvent({
      runId: "resume-run-1",
      stream: "lifecycle",
      data: { phase: "error", error: "ACP runtime backend is not configured." },
    });

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: MANAGER,
      steerMode: "interrupt",
      input: {
        type: "acp-progress",
        text:
          "A gateway restart cut lc-harness-55b's turn short, and resuming it failed. " +
          `Its chat and its work so far are kept: send it a message to have it carry on. Check its chat (${HARNESS}) for the error.`,
        data: { event: "error", childSessionKey: HARNESS },
      },
    });
    relay.dispose();
  });

  it("is watched for the manager only when it is a restart's resume of a harness with a manager", () => {
    const entry = { sessionId: "s-1", updatedAt: 1, spawnedBy: MANAGER, label: "lc-harness-55b" };
    expect(
      startHarnessRestartRelay({
        runId: "r-1",
        sessionKey: HARNESS,
        entry,
        agentId: "claude",
        systemEntries: [{ type: "lock" }],
      }),
    ).toBeUndefined();
    expect(
      startHarnessRestartRelay({
        runId: "r-2",
        sessionKey: HARNESS,
        entry: { sessionId: "s-1", updatedAt: 1 },
        agentId: "claude",
        systemEntries: [{ type: "gateway-restart" }],
      }),
    ).toBeUndefined();
    const relay = startHarnessRestartRelay({
      runId: "r-3",
      sessionKey: HARNESS,
      entry,
      agentId: "claude",
      systemEntries: [{ type: "gateway-restart" }],
    });
    expect(relay).toBeDefined();
    relay?.dispose();
  });

  it("does not say a restart cut the turn when it was the heartbeat that resumed it", () => {
    const entry = { sessionId: "s-1", updatedAt: 1, spawnedBy: MANAGER, label: "lc-harness-55b" };
    const relay = startHarnessRestartRelay({
      runId: "r-heartbeat",
      sessionKey: HARNESS,
      entry,
      agentId: "claude",
      systemEntries: [{ type: "gateway-restart", data: { resumedBy: "reset" } }],
    });

    emitAgentEvent({
      runId: "r-heartbeat",
      stream: "lifecycle",
      data: { phase: "error", error: "the account failed" },
    });

    expect(relay).toBeDefined();
    const text = (delivered.deliver.mock.calls.at(-1)?.[0] as { input: { text: string } } | undefined)?.input.text;
    expect(text).toBe(`lc-harness-55b run failed. Check its chat (${HARNESS}) for the error.`);
    relay?.dispose();
  });

  it("cleans control/bidi chars in the harness label and falls back to agentId when empty", () => {
    const dirtyEntry = { sessionId: "s-1", updatedAt: 1, spawnedBy: MANAGER, label: "coder\u202e\u200b\n1" };
    const relay1 = startHarnessRestartRelay({
      runId: "r-dirty-label",
      sessionKey: HARNESS,
      entry: dirtyEntry,
      agentId: "claude",
      systemEntries: [{ type: "gateway-restart", data: { resumedBy: "reset" } }],
    });
    emitAgentEvent({
      runId: "r-dirty-label",
      stream: "lifecycle",
      data: { phase: "error", error: "the account failed" },
    });
    const text1 = (delivered.deliver.mock.calls.at(-1)?.[0] as { input: { text: string } } | undefined)?.input.text;
    expect(text1).toBe(`coder 1 run failed. Check its chat (${HARNESS}) for the error.`);
    relay1?.dispose();

    const ctrlOnlyEntry = { sessionId: "s-1", updatedAt: 1, spawnedBy: MANAGER, label: "\u202e\u200b\n\t" };
    const relay2 = startHarnessRestartRelay({
      runId: "r-ctrl-only",
      sessionKey: HARNESS,
      entry: ctrlOnlyEntry,
      agentId: "claude",
      systemEntries: [{ type: "gateway-restart", data: { resumedBy: "reset" } }],
    });
    emitAgentEvent({
      runId: "r-ctrl-only",
      stream: "lifecycle",
      data: { phase: "error", error: "the account failed" },
    });
    const text2 = (delivered.deliver.mock.calls.at(-1)?.[0] as { input: { text: string } } | undefined)?.input.text;
    expect(text2).toBe(`claude run failed. Check its chat (${HARNESS}) for the error.`);
    relay2?.dispose();
  });

  it("tells the starter once with a stable root key when cut before the coding app opened a session, also across two restarts", () => {
    const entry = { sessionId: "s-1", updatedAt: 1, spawnedBy: MANAGER, label: "coder-before-open" };
    delivered.deliver.mockClear();

    for (const [runId, restartCount] of [
      ["r-boot-1", 1],
      ["r-boot-2", 2],
    ] as const) {
      const relay = startHarnessRestartRelay({
        runId,
        sessionKey: HARNESS,
        entry,
        agentId: "claude",
        systemEntries: [{ type: "gateway-restart", data: { rootRunId: "orig-run-1", restartCount } }],
      });
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: {
          phase: "error",
          error: `${RESTART_BEFORE_SESSION_LEAD}, so it may never have got the message above, and nothing was resumed. If there is no work on it, send it again.`,
        },
      });
      relay?.dispose();
    }

    expect(delivered.deliver).toHaveBeenCalledTimes(2);
    const first = delivered.deliver.mock.calls[0]?.[0] as {
      sessionKey: string;
      idempotencyKey: string;
      input: { type: string; text: string };
    };
    const second = delivered.deliver.mock.calls[1]?.[0] as { idempotencyKey: string };
    expect(first.sessionKey).toBe(MANAGER);
    expect(first.idempotencyKey).toBe("acp-restart-no-session:orig-run-1:1");
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(first.input.type).toBe("acp-progress");
    expect(first.input.text).toBe(
      `A gateway restart cut coder-before-open short before its coding app opened a session, and it was not told to carry on. Its task may stand in its chat (${HARNESS}) although the coding app never got it. If the chat shows no work on it, send the whole task again.`,
    );
  });

  it("does not report a drain-aborted lifecycle error as a run failure to the starter", () => {
    delivered.deliver.mockClear();
    const relay = startAcpSpawnParentStreamRelay({
      runId: "r-drain-aborted",
      parentSessionKey: MANAGER,
      childSessionKey: HARNESS,
      agentId: "coder-drain",
    });

    emitAgentEvent({
      runId: "r-drain-aborted",
      stream: "lifecycle",
      data: {
        phase: "error",
        aborted: true,
        error: "Gateway is draining for restart; new tasks are not accepted",
      },
    });

    expect(delivered.deliver).not.toHaveBeenCalled();
    relay.dispose();
  });
});

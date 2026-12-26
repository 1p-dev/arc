import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CUT_SHORT_LIFECYCLE_FIELD, emitAgentEvent } from "../infra/agent-events.js";
import { __testing as turnChains, takeQueuedTeamChatChain } from "../sessions/team-chat-turn-chain.js";
import { resolveAcpSpawnStreamLogPath, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";
import { managerToldSince, resetSessionToldForTest } from "./session-told.js";

const deliverSystemSessionInputMock = vi.fn(async (_params: unknown) => ({
  deliveryId: "delivery-1",
  status: "queued" as const,
}));
const readAcpSessionEntryMock = vi.fn();
const resolveSessionFilePathMock = vi.fn();
const resolveSessionFilePathOptionsMock = vi.fn();

function collectedTexts() {
  return deliverSystemSessionInputMock.mock.calls.map((call) => {
    const text = (call[0] as { input?: { text?: unknown } } | undefined)?.input?.text;
    return typeof text === "string" ? text : "";
  });
}

describe("startAcpSpawnParentStreamRelay", () => {
  beforeEach(() => {
    deliverSystemSessionInputMock.mockClear();
    readAcpSessionEntryMock.mockReset();
    resolveSessionFilePathMock.mockReset();
    resolveSessionFilePathOptionsMock.mockReset();
    resolveSessionFilePathOptionsMock.mockImplementation((value: unknown) => value);
    resetSessionToldForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T01:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Frank, 21 Nov: "there should be no auto reply ofc, agents decide who they reply to", and every harness has Arc's
  // MCP everywhere (lane L), so a harness reports with `manager_respond` or `teammate`, Codex on a paired computer
  // included; what the runtime has to say, a failure, still reaches the starter.
  it("sends nothing of a completed run, whatever the harness wrote, and still tells a failure", () => {
    const start = (runId: string, agentId: string) =>
      startAcpSpawnParentStreamRelay({
        runId,
        parentSessionKey: "agent:main:aa:parent-1",
        childSessionKey: `agent:${agentId}:acp:child-1`,
        agentId,
        deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
      });
    start("run-done", "codex");
    start("run-failed", "claude");

    // Quiet for longer than the stall notice the removed progress stream gave.
    vi.advanceTimersByTime(120_000);
    emitAgentEvent({ runId: "run-done", stream: "assistant", data: { delta: "All done, branch pushed." } });
    emitAgentEvent({
      runId: "run-done",
      stream: "lifecycle",
      data: { phase: "end", startedAt: 1_000, endedAt: 2_000 },
    });
    emitAgentEvent({ runId: "run-failed", stream: "lifecycle", data: { phase: "error", error: "adapter exited" } });

    expect(collectedTexts()).toEqual(["claude run failed. Check its chat (agent:claude:acp:child-1) for the error."]);
    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:parent-1",
        steerMode: "interrupt",
        input: expect.objectContaining({ kind: "system", type: "acp-progress" }),
      }),
    );
  });

  // Security re-read of lane J, G1: what the relay brings goes into the starter's chat and its model.
  it("tells the starter a failure masked of the stored secrets the harness's words may hold", async () => {
    const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-masked",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: "agent:codex:acp:child-1",
      agentId: "codex",
      deps: {
        deliverSystemSessionInput: deliverSystemSessionInputMock,
        secretValues: async (key) => (key === "agent:codex:acp:child-1" ? [STORED] : []),
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    emitAgentEvent({
      runId: "run-masked",
      stream: "lifecycle",
      data: { phase: "error", error: `login with ${STORED} was refused` },
    });

    expect(collectedTexts()).toHaveLength(1);
    expect(collectedTexts()[0]).not.toContain(STORED);
    expect(collectedTexts()[0]).toBe("codex run failed. Check its chat (agent:codex:acp:child-1) for the error.");
    relay.dispose();
  });

  // Security review of lane J, M2: "start a harness, hear it fail, start another" began a fresh chain each round.
  it("wakes the starter one hop further on the chain its start continued, so the turn it wakes counts", () => {
    turnChains.reset();
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-chain",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: "agent:codex:acp:child-1",
      agentId: "codex",
      teamChatChain: { id: "start-chain", hop: 9 },
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });
    emitAgentEvent({ runId: "run-chain", stream: "lifecycle", data: { phase: "error", error: "adapter exited" } });

    expect(collectedTexts()).toHaveLength(1);
    expect(takeQueuedTeamChatChain("agent:main:aa:parent-1")).toEqual({ id: "start-chain", hop: 10 });
    relay.dispose();
    turnChains.reset();
  });

  it("ignores turns with other runIds in the same child session (human-driven turns stay out of the parent)", () => {
    // Direct typing into the child chat starts its own run on the SAME child
    // session. The spawn relay is scoped to the spawn task's runId, so a
    // human-driven turn must produce NO acp-progress delivery to the parent.
    const relay = startAcpSpawnParentStreamRelay({
      runId: "spawn-run-1",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: "agent:claude:acp:child-1",
      agentId: "claude",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    const before = deliverSystemSessionInputMock.mock.calls.length;
    emitAgentEvent({
      runId: "human-webchat-run-1",
      stream: "assistant",
      data: { delta: "answer typed back to the human" },
    });
    emitAgentEvent({
      runId: "human-webchat-run-1",
      stream: "lifecycle",
      data: { phase: "end", startedAt: 1_000, endedAt: 2_000 },
    });
    vi.advanceTimersByTime(50);

    expect(deliverSystemSessionInputMock.mock.calls).toHaveLength(before);
    relay.dispose();
  });

  it("auto-disposes stale relays after max lifetime timeout", () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-3",
      parentSessionKey: "agent:main:main",
      childSessionKey: "agent:codex:acp:child-3",
      agentId: "codex",
      maxRelayLifetimeMs: 1_000,
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    vi.advanceTimersByTime(1_001);
    expect(collectedTexts().some((text) => text.includes("stream relay timed out after 1s"))).toBe(true);

    const before = deliverSystemSessionInputMock.mock.calls.length;
    emitAgentEvent({
      runId: "run-3",
      stream: "assistant",
      data: {
        delta: "late output",
      },
    });
    vi.advanceTimersByTime(5);

    expect(deliverSystemSessionInputMock.mock.calls).toHaveLength(before);
    relay.dispose();
  });

  it("enriches a 6h relay timeout with still-running status, quiet-since time, child meta update, and noteManagerTold (T-1213 Part B)", () => {
    const childKey = "agent:agy-local:acp:child-running";
    const lastActivityAt = Date.parse("2026-03-04T00:15:00.000Z");
    let storedAcp: Record<string, unknown> = {
      backend: "arc",
      agent: "antigravity",
      runtimeSessionName: childKey,
      mode: "persistent",
      state: "running",
      lastActivityAt,
    };
    const upsertAcpSessionMetaMock = vi.fn(
      (params: {
        sessionKey: string;
        mutate: (current: Record<string, unknown> | undefined) => Record<string, unknown> | null | undefined;
      }) => {
        const next = params.mutate(storedAcp);
        if (next) {
          storedAcp = next;
        }
        return Promise.resolve(null);
      },
    );

    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-timeout-running",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: childKey,
      agentId: "agy-local",
      maxRelayLifetimeMs: 21_600_000,
      deps: {
        deliverSystemSessionInput: deliverSystemSessionInputMock,
        hasRunningTurn: () => true,
        readAcpSessionEntry: () =>
          ({
            sessionKey: childKey,
            acp: storedAcp,
            entry: { sessionId: "s-run", updatedAt: lastActivityAt, acp: storedAcp },
          }) as never,
        upsertAcpSessionMeta: upsertAcpSessionMetaMock as never,
      },
    });

    const beforeTimeout = Date.now();
    vi.advanceTimersByTime(21_600_001);

    expect(collectedTexts()).toEqual([
      "agy-local stream relay timed out after 21600s without completion (still running, quiet since 00:15 UTC). Send it a message or stop it.",
    ]);
    expect(upsertAcpSessionMetaMock).toHaveBeenCalledTimes(1);
    expect(storedAcp).toMatchObject({
      state: "running",
      lastActivityAt,
      lastError: expect.stringContaining("still running, quiet since 00:15 UTC"),
    });
    expect(managerToldSince(childKey, beforeTimeout)).toBe(true);
    relay.dispose();
  });

  it("marks a non-running child as error with lastError on relay timeout and calls noteManagerTold (T-1213 Part B)", () => {
    const childKey = "agent:agy-local:acp:child-stopped";
    const lastActivityAt = Date.parse("2026-03-04T00:45:00.000Z");
    let storedAcp: Record<string, unknown> = {
      backend: "arc",
      agent: "antigravity",
      runtimeSessionName: childKey,
      mode: "persistent",
      state: "idle",
      lastActivityAt,
    };
    const upsertAcpSessionMetaMock = vi.fn(
      (params: {
        sessionKey: string;
        mutate: (current: Record<string, unknown> | undefined) => Record<string, unknown> | null | undefined;
      }) => {
        const next = params.mutate(storedAcp);
        if (next) {
          storedAcp = next;
        }
        return Promise.resolve(null);
      },
    );

    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-timeout-idle",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: childKey,
      agentId: "agy-local",
      maxRelayLifetimeMs: 21_600_000,
      deps: {
        deliverSystemSessionInput: deliverSystemSessionInputMock,
        hasRunningTurn: () => false,
        readAcpSessionEntry: () =>
          ({
            sessionKey: childKey,
            acp: storedAcp,
            entry: { sessionId: "s-idle", updatedAt: lastActivityAt, acp: storedAcp },
          }) as never,
        upsertAcpSessionMeta: upsertAcpSessionMetaMock as never,
      },
    });

    const beforeTimeout = Date.now();
    vi.advanceTimersByTime(21_600_001);

    expect(collectedTexts()).toEqual([
      "agy-local stream relay timed out after 21600s without completion (not running, quiet since 00:45 UTC). Check its transcript, send it a message, or stop it.",
    ]);
    expect(upsertAcpSessionMetaMock).toHaveBeenCalledTimes(1);
    expect(storedAcp).toMatchObject({
      state: "error",
      lastActivityAt,
      lastError: expect.stringContaining("not running, quiet since 00:45 UTC"),
    });
    expect(managerToldSince(childKey, beforeTimeout)).toBe(true);
    relay.dispose();
  });

  // The review of lane G, G3, moved here when lane J's start relay replaced the harness's auto reply: the
  // parent's turn a failure wakes carries the scheduled jobs the harness's work descends from, and nothing for none. A
  // completed run tells the parent nothing (the harness answers for itself), so a failure is what carries them.
  it("carries the scheduled jobs of the harness's run to the parent with a failure, and none for a run with none", async () => {
    const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
    resetRunTurnOriginsForTest();
    holdRunTurnOrigin(
      "run-jobs",
      { origin: "operator", passedOn: true, scheduledJobs: ["job-w"] },
      "agent:claude:acp:child-jobs",
    );
    const finish = (runId: string, childSessionKey: string) => {
      startAcpSpawnParentStreamRelay({
        runId,
        parentSessionKey: "agent:main:aa:parent-jobs",
        childSessionKey,
        agentId: "claude",
        deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
      });
      emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "error", error: "adapter exited" } });
      const last = deliverSystemSessionInputMock.mock.calls.at(-1)?.[0] as
        | { input?: Record<string, unknown> }
        | undefined;
      return last?.input;
    };

    const input = finish("run-jobs", "agent:claude:acp:child-jobs");
    expect(input).toMatchObject({ kind: "system", scheduledJobs: ["job-w"] });
    // Stamped from the harness's run and parent's own records (`harnessNoticeStamp` / `sessionEndNoticeTurn`):
    // carries `origin: "operator"` when both sides are inside, and no origin for an unrecorded run.
    expect(input).toMatchObject({ origin: "operator" });
    const unrecorded = finish("run-none", "agent:claude:acp:child-none");
    expect(unrecorded).not.toHaveProperty("scheduledJobs");
    expect(unrecorded).not.toHaveProperty("origin");
    resetRunTurnOriginsForTest();
  });

  // Roll 121 on mai: a harness chat moved to the Trash mid-turn sent its
  // manager the closed line and then an empty "claude run completed.".
  it("says nothing of a turn cut short on purpose, and ends the relay", () => {
    const onDispose = vi.fn();
    startAcpSpawnParentStreamRelay({
      runId: "run-cut",
      parentSessionKey: "agent:pip:aa:parent-cut",
      childSessionKey: "agent:claude:acp:child-cut",
      agentId: "claude",
      onDispose,
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({ runId: "run-cut", stream: "assistant", data: { delta: "Half an answ" } });
    emitAgentEvent({
      runId: "run-cut",
      stream: "lifecycle",
      data: { phase: "end", [CUT_SHORT_LIFECYCLE_FIELD]: true },
    });

    expect(collectedTexts()).toEqual([]);
    expect(onDispose).toHaveBeenCalledTimes(1);
    // Ended: a later end of the same run is not told either.
    emitAgentEvent({ runId: "run-cut", stream: "lifecycle", data: { phase: "end" } });
    expect(collectedTexts()).toEqual([]);
  });

  it("resolves ACP spawn stream log path from session metadata", () => {
    readAcpSessionEntryMock.mockReturnValue({
      storePath: "/tmp/player-one/agents/codex/sessions/sessions.json",
      entry: {
        sessionId: "sess-123",
        sessionFile: "/tmp/player-one/agents/codex/sessions/sess-123.jsonl",
      },
    });
    resolveSessionFilePathMock.mockReturnValue("/tmp/player-one/agents/codex/sessions/sess-123.jsonl");

    const resolved = resolveAcpSpawnStreamLogPath({
      childSessionKey: "agent:codex:acp:child-1",
      deps: {
        readAcpSessionEntry: readAcpSessionEntryMock,
        resolveSessionFilePath: resolveSessionFilePathMock,
        resolveSessionFilePathOptions: resolveSessionFilePathOptionsMock,
      },
    });

    expect(resolved).toBe(
      path.join(
        path.dirname(path.resolve("/tmp/player-one/agents/codex/sessions/sess-123.jsonl")),
        "sess-123.acp-stream.jsonl",
      ),
    );
    expect(readAcpSessionEntryMock).toHaveBeenCalledWith({
      sessionKey: "agent:codex:acp:child-1",
    });
    expect(resolveSessionFilePathMock).toHaveBeenCalledWith(
      "sess-123",
      expect.objectContaining({
        sessionId: "sess-123",
      }),
      expect.objectContaining({
        storePath: "/tmp/player-one/agents/codex/sessions/sessions.json",
      }),
    );
  });
});

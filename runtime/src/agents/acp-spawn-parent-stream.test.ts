import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CUT_SHORT_LIFECYCLE_FIELD, emitAgentEvent } from "../infra/agent-events.js";
import { resolveAcpSpawnStreamLogPath, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";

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
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-04T01:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells the parent nothing while the run works, then how it ended, with its final message", () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-1",
      parentSessionKey: "agent:main:aa:parent-1",
      childSessionKey: "agent:codex:acp:child-1",
      agentId: "codex",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    // Quiet for longer than the stall notice the removed progress stream gave.
    vi.advanceTimersByTime(120_000);
    emitAgentEvent({ runId: "run-1", stream: "assistant", data: { delta: "hello from child" } });
    vi.advanceTimersByTime(5_000);
    expect(collectedTexts()).toEqual([]);

    emitAgentEvent({
      runId: "run-1",
      stream: "lifecycle",
      data: {
        phase: "end",
        startedAt: 1_000,
        endedAt: 3_100,
      },
    });

    const texts = collectedTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("codex run completed in 2s");
    expect(texts[0]).toContain("Final message from codex:\n\nhello from child");
    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:parent-1",
        input: expect.objectContaining({
          kind: "system",
          type: "acp-progress",
        }),
      }),
    );
    relay.dispose();
  });

  it("hands the answer to a teammate's message to the reply hook, and writes no entry for it", () => {
    const deliverReply = vi.fn(async (_text: string) => undefined);
    const relay = startAcpSpawnParentStreamRelay({
      runId: "team-run-1",
      parentSessionKey: "agent:main:main",
      childSessionKey: "agent:claude:acp:child-1",
      agentId: "claude",
      deliverReply,
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({ runId: "team-run-1", stream: "assistant", data: { delta: "The branch is rebased." } });
    emitAgentEvent({
      runId: "team-run-1",
      stream: "lifecycle",
      data: { phase: "end", startedAt: 1_000, endedAt: 2_000 },
    });

    expect(deliverReply).toHaveBeenCalledWith("The branch is rebased.");
    expect(collectedTexts()).toEqual([]);
    relay.dispose();
  });

  it("writes the entry the reply hook asks for when the answer was not delivered", async () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "team-run-4",
      parentSessionKey: "agent:main:main",
      childSessionKey: "agent:claude:acp:child-1",
      agentId: "claude",
      deliverReply: async () => "The answer could not be delivered.",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({ runId: "team-run-4", stream: "assistant", data: { delta: "Done." } });
    emitAgentEvent({ runId: "team-run-4", stream: "lifecycle", data: { phase: "end" } });
    await vi.advanceTimersByTimeAsync(0);

    expect(collectedTexts()).toEqual(["The answer could not be delivered."]);
    relay.dispose();
  });

  it("keeps a failed turn and a turn with no answer as entries when it answers a teammate", () => {
    const deliverReply = vi.fn(async (_text: string) => undefined);
    const start = (runId: string) =>
      startAcpSpawnParentStreamRelay({
        runId,
        parentSessionKey: "agent:main:main",
        childSessionKey: "agent:claude:acp:child-1",
        agentId: "claude",
        deliverReply,
        deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
      });
    start("team-run-2");
    start("team-run-3");

    emitAgentEvent({ runId: "team-run-2", stream: "lifecycle", data: { phase: "end" } });
    emitAgentEvent({ runId: "team-run-3", stream: "lifecycle", data: { phase: "error", error: "boom" } });

    expect(deliverReply).not.toHaveBeenCalled();
    expect(collectedTexts()).toEqual([
      "claude finished your team chat message without a written reply.",
      "claude run failed: boom",
    ]);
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

  it("keeps the whitespace between deltas in the final message", () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-5",
      parentSessionKey: "agent:main:main",
      childSessionKey: "agent:codex:acp:child-5",
      agentId: "codex",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({ runId: "run-5", stream: "assistant", data: { delta: "hello" } });
    emitAgentEvent({ runId: "run-5", stream: "assistant", data: { delta: " world" } });
    emitAgentEvent({ runId: "run-5", stream: "lifecycle", data: { phase: "end" } });

    expect(collectedTexts()).toEqual(["codex run completed.\n\nFinal message from codex:\n\nhello world"]);
    relay.dispose();
  });

  it("delivers the child's final message on completion, newlines intact, as an interrupt", () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-6",
      parentSessionKey: "agent:coordinator:aa:parent-6",
      childSessionKey: "agent:claude:acp:child-6",
      agentId: "claude",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({
      runId: "run-6",
      stream: "assistant",
      data: {
        delta: "Done.\n\n**Output:**\n```\nHello, World!\n```",
      },
    });
    emitAgentEvent({
      runId: "run-6",
      stream: "lifecycle",
      data: {
        phase: "end",
        startedAt: 1_000,
        endedAt: 2_000,
      },
    });

    const completion = deliverSystemSessionInputMock.mock.calls
      .map((call) => call[0] as { steerMode?: string; input?: { text?: string; suppressAssistantDisplay?: boolean } })
      .find((params) => params.input?.text?.includes("run completed"));
    expect(completion).toBeDefined();
    expect(completion?.input?.text).toContain("Final message from claude:");
    expect(completion?.input?.text).toContain("**Output:**\n```\nHello, World!\n```");
    expect(completion?.input?.suppressAssistantDisplay).toBe(false);
    expect(completion?.steerMode).toBe("interrupt");
    relay.dispose();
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

  it("marks an over-long final message as truncated", () => {
    const relay = startAcpSpawnParentStreamRelay({
      runId: "run-8",
      parentSessionKey: "agent:main:aa:parent-8",
      childSessionKey: "agent:claude:acp:child-8",
      agentId: "claude",
      deps: { deliverSystemSessionInput: deliverSystemSessionInputMock },
    });

    emitAgentEvent({
      runId: "run-8",
      stream: "assistant",
      data: {
        delta: "x".repeat(17_000),
      },
    });
    emitAgentEvent({
      runId: "run-8",
      stream: "lifecycle",
      data: {
        phase: "end",
      },
    });

    const texts = collectedTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("…(final message truncated)");
    expect(texts[0].length).toBeLessThan(16_500);
    relay.dispose();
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

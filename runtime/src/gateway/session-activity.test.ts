import { describe, expect, it } from "vitest";
import { resolveSessionActivity } from "./session-activity.js";

describe("session activity resolver", () => {
  const sessionKey = "agent:main:aa:test-session";

  it("treats an in-memory run as active", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        activeRunId: "run-1",
        queuedRunPending: true,
        status: "running",
      }),
    ).toMatchObject({
      state: "running",
      active: true,
      awaitingUser: false,
      source: "active_run",
      activeRunId: "run-1",
    });
  });

  it("keeps the session active while same-session work is queued", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        queuedRunPending: true,
        status: null,
      }),
    ).toMatchObject({
      state: "queued",
      active: true,
      source: "queue",
      queuedRunPending: true,
    });
  });

  it("keeps the session active between tools_load and the continuation run", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        autoContinuationPending: {
          kind: "tools_load",
          scheduledAt: 100,
          expiresAt: Date.now() + 60_000,
        },
        status: null,
      }),
    ).toMatchObject({
      state: "tool_continuation",
      active: true,
      source: "auto_continuation",
      autoContinuationPending: { kind: "tools_load" },
    });
  });

  it("detects a waiting user_prompt even when an assistant wait message follows it", () => {
    const activity = resolveSessionActivity({
      sessionKey,
      status: "done",
      messages: [
        {
          role: "toolResult",
          toolName: "user_prompt",
          toolCallId: "tool-1",
          content: [{ type: "text", text: JSON.stringify({ status: "waiting", promptId: "p1" }) }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "I will wait for your answer." }],
        },
      ],
    });

    expect(activity).toMatchObject({
      state: "waiting_for_user",
      active: false,
      awaitingUser: true,
      source: "user_prompt",
      prompt: {
        toolName: "user_prompt",
        toolCallId: "tool-1",
        promptId: "p1",
        status: "waiting",
      },
    });
  });

  it("returns idle once the user has answered a waiting prompt", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        status: null,
        messages: [
          {
            role: "toolResult",
            toolName: "user_prompt",
            content: [{ type: "text", text: JSON.stringify({ status: "waiting", promptId: "p1" }) }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "I will wait for your answer." }],
          },
          {
            role: "user",
            content: [{ type: "text", text: "Use option A." }],
          },
        ],
      }),
    ).toMatchObject({
      state: "idle",
      active: false,
      awaitingUser: false,
    });
  });

  it("does not trust a stale persisted running status without runtime state", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        status: "running",
      }),
    ).toMatchObject({
      state: "idle",
      active: false,
      source: "idle",
    });
  });

  it("reports an accepted-but-not-yet-started turn as active over the previous turn's done status", () => {
    // The accept->lifecycle:start spin-up window: no in-memory run, nothing
    // queued, and the persisted status is the PREVIOUS turn's "done". Without
    // the accept marker this resolved to "stopped" and the UI dropped the run
    // indicator for several seconds.
    expect(
      resolveSessionActivity({
        sessionKey,
        acceptPending: "run-9",
        status: "done",
      }),
    ).toMatchObject({
      state: "queued",
      active: true,
      awaitingUser: false,
      source: "queue",
      queuedRunPending: true,
      activeRunId: "run-9",
    });
  });

  it("lets a real in-memory run win over an accept-pending marker", () => {
    expect(
      resolveSessionActivity({
        sessionKey,
        activeRunId: "run-real",
        acceptPending: "run-9",
        status: "running",
      }),
    ).toMatchObject({
      state: "running",
      source: "active_run",
      activeRunId: "run-real",
    });
  });

  it("lets lane-queued work win over an accept-pending marker", () => {
    const activity = resolveSessionActivity({
      sessionKey,
      queuedRunPending: true,
      acceptPending: "run-9",
      status: null,
    });
    expect(activity).toMatchObject({ state: "queued", source: "queue" });
    // The lane-queued branch wins outright; it does not carry the marker runId.
    expect(activity.activeRunId).toBeUndefined();
  });

  it("treats a fresh accept as a starting turn rather than a stale waiting prompt", () => {
    // The user just answered a waiting user_prompt; the answer may not be in the
    // transcript tail yet. The accept marker means a new turn is starting, so we
    // must report active and NOT resolve back to waiting_for_user (which would
    // clear the optimistic run indicator -> the same flicker).
    expect(
      resolveSessionActivity({
        sessionKey,
        acceptPending: "run-9",
        status: "done",
        messages: [
          {
            role: "toolResult",
            toolName: "user_prompt",
            content: [{ type: "text", text: JSON.stringify({ status: "waiting", promptId: "p1" }) }],
          },
        ],
      }),
    ).toMatchObject({
      state: "queued",
      active: true,
      source: "queue",
      activeRunId: "run-9",
    });
  });

  it("carries the stuck-turn notice on a running turn only (#778)", () => {
    const stuck = { noticeAt: 2_000, lastProgressAt: 1_000 };

    expect(resolveSessionActivity({ sessionKey, activeRunId: "run-1", stuck })).toMatchObject({
      state: "running",
      stuck,
    });
    expect(resolveSessionActivity({ sessionKey, activeRunId: "run-1", stuck: null })).not.toHaveProperty("stuck");
    // A finished turn has nothing to be stuck on, whatever the caller passes.
    expect(resolveSessionActivity({ sessionKey, status: "done", stuck })).not.toHaveProperty("stuck");
  });

  it("reports a disk-held turn as queued/active with its hold reason over stale done status (T-1202)", () => {
    const hold = {
      key: "disk-critical",
      pauseReason: "disk" as const,
      reason: "disk critical: free space is nearly exhausted",
      sinceMs: 1_000,
    };
    expect(resolveSessionActivity({ sessionKey, status: "done", hold })).toMatchObject({
      state: "queued",
      active: true,
      queuedRunPending: true,
      source: "queue",
      hold,
    });
    expect(resolveSessionActivity({ sessionKey, activeRunId: "run-1", hold })).not.toHaveProperty("hold");
  });
});

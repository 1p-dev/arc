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
});

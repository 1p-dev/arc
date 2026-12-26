import { describe, expect, it } from "vitest";
import { resolveRunStarter } from "../../gateway/session-lifecycle-state.js";
import { SENDER_NOTICE_ENTRY_TYPE, unansweredNoticeFor } from "./sender-notice.js";
import type { QueuedSessionInput } from "./types.js";

const LEAD = "agent:arc-manager:subagent:lead";
const WORKER = "agent:arc-coder:acp:worker";

function droppedTeammateMessage(overrides: { headline?: string; fromSessionKey?: string } = {}): QueuedSessionInput {
  return {
    deliveryId: "d-1",
    sessionKey: LEAD,
    idempotencyKey: "tc-1",
    inputKind: "user",
    attempts: 10,
    availableAt: 0,
    createdAt: 0,
    updatedAt: 0,
    lastError: "ModelFallbackFailureError: All models failed (2): anthropic/claude-opus-5-5: in cooldown",
    payload: {
      input: {
        kind: "user",
        text: "the run passed",
        teamChat: {
          record: {
            threadId: "t-1",
            replyId: "r-1",
            fromAgentId: "arc-coder",
            fromSessionKey: overrides.fromSessionKey ?? WORKER,
            toAgentId: "arc-manager",
            toSessionKey: LEAD,
            deliveryMode: "wake",
            direction: "outgoing",
            ...(overrides.headline ? { headline: overrides.headline } : {}),
          },
        },
      },
    },
  } as QueuedSessionInput;
}

describe("the word a teammate's sender gets when its message was read but not answered", () => {
  it("says it arrived, that its turn did not finish, and that nothing is sent again", () => {
    const notice = unansweredNoticeFor(
      droppedTeammateMessage({ headline: "Checks passed" }),
      "run-end-1",
      "after-wait",
    );
    expect(notice).toMatchObject({
      sessionKey: WORKER,
      idempotencyKey: "run-end-1",
      input: { kind: "system", type: SENDER_NOTICE_ENTRY_TYPE, severity: "warn" },
    });
    expect(notice?.input.text).toBe(
      `Your message "Checks passed" to arc-manager (session ${LEAD}) arrived, but its turn did not finish: the AI ` +
        "provider was overloaded, and a second try after a short wait failed too. Arc will not try again by itself. " +
        "The message is still in that chat, and part of the work may already be done. If you still need an answer, " +
        "wait a few minutes, then send a short follow-up there instead of the whole message again.",
    );
    expect(notice?.input.text).not.toMatch(/not delivered|dropped|no answer|the run passed/u);
    // No team-chat record: its own turn neither waits nor sends a notice when it fails.
    expect(notice?.input).not.toHaveProperty("teamChat");
  });

  it("says the turn stopped partway when it had begun its work and could not wait", () => {
    const notice = unansweredNoticeFor(droppedTeammateMessage({ headline: "Checks passed" }), "run-end-1", "partway");
    expect(notice?.input.text).toBe(
      `Your message "Checks passed" to arc-manager (session ${LEAD}) arrived, but its turn stopped partway: the AI ` +
        "provider was overloaded. Arc will not try again by itself. The message is still in that chat, and part of the " +
        "work may already be done. If you still need an answer, wait a few minutes, then send a short follow-up " +
        "there instead of the whole message again.",
    );
  });

  it("does not say that work may be done when the turn had done nothing", () => {
    const notice = unansweredNoticeFor(droppedTeammateMessage({ headline: "Checks passed" }), "run-end-1", "at-once");
    expect(notice?.input.text).toBe(
      `Your message "Checks passed" to arc-manager (session ${LEAD}) arrived but got no answer: the AI provider was ` +
        "overloaded. Arc will not try again by itself. The message is still in that chat. If you still need an " +
        "answer, wait a few minutes, then send a short follow-up there instead of the whole message again.",
    );
  });

  it("starts a turn on the target's news, as the line about its failed run does", () => {
    const input = unansweredNoticeFor(droppedTeammateMessage(), "run-end-1", "after-wait")?.input;
    const data = input?.kind === "system" ? input.data : undefined;
    expect(
      resolveRunStarter({ inputSystemEntry: { type: SENDER_NOTICE_ENTRY_TYPE, ...(data ? { data } : {}) } }),
    ).toEqual({
      sessionKey: LEAD,
    });
  });

  it("tells nobody for a session's message to itself", () => {
    expect(unansweredNoticeFor(droppedTeammateMessage({ fromSessionKey: LEAD }), "run-end-1", "partway")).toBeNull();
  });
});

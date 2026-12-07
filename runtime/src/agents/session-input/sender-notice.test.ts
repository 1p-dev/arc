import { describe, expect, it } from "vitest";
import { resolveSystemEntryToolDisable } from "../../engram/runtime-policy.js";
import { INBOUND_SYSTEM_ENTRY_TYPE_VALUES } from "../../sessions/system-entry.js";
import { SENDER_NOTICE_ENTRY_TYPE, senderNoticeFor } from "./sender-notice.js";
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

describe("the word a teammate's sender gets when its message was dropped (T-1206)", () => {
  it("goes to the sender, says which message, to whom and why, once per drop", () => {
    const notice = senderNoticeFor(droppedTeammateMessage({ headline: "Checks passed" }), 10);
    expect(notice).toMatchObject({
      sessionKey: WORKER,
      idempotencyKey: "d-1:sender-undelivered",
      input: { kind: "system", type: SENDER_NOTICE_ENTRY_TYPE, severity: "warn" },
    });
    expect(notice?.input.text).toBe(
      `Your message "Checks passed" to arc-manager (session ${LEAD}) was not delivered: its turn failed 10 times and ` +
        "the message was dropped (last error: ModelFallbackFailureError: All models failed (2): anthropic/claude-opus-5-5: " +
        "in cooldown). Send it again if it is still needed.",
    );
    // The message's own words never travel in the notice.
    expect(notice?.input.text).not.toContain("the run passed");
    // It carries no team-chat record, so its own drop could never send another notice.
    expect(notice?.input).not.toHaveProperty("teamChat");
  });

  it("names the message by its reply id when it had no headline", () => {
    expect(senderNoticeFor(droppedTeammateMessage(), 3)?.input.text).toContain(
      "Your message reply id r-1 to arc-manager",
    );
  });

  it("tells nobody for input with no teammate sender, or a session's message to itself", () => {
    const timer = {
      ...droppedTeammateMessage(),
      inputKind: "system",
      payload: { input: { kind: "system", type: "timer-callback", text: "tick" } },
    } as QueuedSessionInput;
    expect(senderNoticeFor(timer, 3)).toBeNull();
    expect(senderNoticeFor(droppedTeammateMessage({ fromSessionKey: LEAD }), 3)).toBeNull();
  });

  it("is a type a caller may send in, starting a turn with the sender's tools so it can resend", () => {
    expect(INBOUND_SYSTEM_ENTRY_TYPE_VALUES).toContain(SENDER_NOTICE_ENTRY_TYPE);
    const policy = {
      lane: undefined,
      inputType: SENDER_NOTICE_ENTRY_TYPE,
      inputDataKind: undefined,
      admission: undefined,
    };
    expect(resolveSystemEntryToolDisable({ ...policy, agentId: "arc-coder" })).toBeUndefined();
    // Engram's memory runs stay tool-free, as for every other type.
    expect(resolveSystemEntryToolDisable({ ...policy, agentId: "engram" })).toBe(true);
  });
});

import { describe, expect, it, vi } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { resolveSystemEntryToolDisable } from "../../engram/runtime-policy.js";
import { readRunResult } from "../../run-notice/payload.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { leadOwnerFailure } from "../../sessions/owner-failure-text.js";
import { INBOUND_SYSTEM_ENTRY_TYPE_VALUES } from "../../sessions/system-entry.js";
import type { ScheduledJobMakers } from "../../sessions/turn-scheduled-jobs.js";
import {
  SENDER_NOTICE_ENTRY_TYPE,
  runNoticeFailureLeadNotice,
  senderNoticeFor,
  unansweredNoticeFor,
} from "./sender-notice.js";
import type { QueuedSessionInput } from "./types.js";

const inside = vi.hoisted(() => ({ keys: new Set<string>() }));
vi.mock("../tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/policy/inside-session.js")>()),
  insideSessionPassesOn: (key: string) => inside.keys.has(key),
}));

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
  it("tells a trusted contact's chat that it was not delivered, and nothing of the chat it was for", () => {
    const item = droppedTeammateMessage({ headline: "Budget" });
    const input = item.payload.input;
    if (input.kind !== "user" || !input.teamChat) {
      throw new Error("a user input with a record");
    }
    input.teamChat.record.fromContact = { id: "contact_robin", name: "Robin Example" };
    const notice = senderNoticeFor(item, 10);
    expect(notice?.sessionKey).toBe(WORKER);
    expect(notice?.input.text).toContain("was not delivered");
    const said = JSON.stringify(notice?.input);
    for (const hidden of [LEAD, "arc-manager", "ModelFallbackFailureError", "d-1"]) {
      expect(said).not.toContain(hidden);
    }
    // Nor of a turn there that an overloaded provider ended, which any other sender is told of.
    expect(unansweredNoticeFor(item, "run-1", "partway")).toBeNull();
    expect(unansweredNoticeFor(droppedTeammateMessage(), "run-1", "partway")?.sessionKey).toBe(WORKER);
  });

  it("gives a model failure's full reason to an inside chat, and the neutral sentence to any other", () => {
    const item = droppedTeammateMessage();
    item.lastError = leadOwnerFailure("Work (openai-codex:work) hit its weekly limit.");
    inside.keys.add(WORKER);
    expect(senderNoticeFor(item, 3)?.input.text).toContain("Work (openai-codex:work) hit its weekly limit.");
    inside.keys.clear();
    const said = senderNoticeFor(item, 3)?.input.text;
    expect(said).toContain(CONTACT_FAILURE_TEXT);
    expect(said).not.toContain("openai-codex:work");
  });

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

describe("the word a session's lead gets when a run notice is dropped (T-1201)", () => {
  function droppedRunNotice(
    overrides: {
      lastError?: string;
      data?: Record<string, unknown>;
      sessionKey?: string;
      origin?: MessageOrigin | null;
      ownerAuthorityWithheld?: true;
      scheduledJobs?: string[];
      scheduledJobMakers?: ScheduledJobMakers;
    } = {},
  ): QueuedSessionInput {
    return {
      deliveryId: "d-run-1",
      sessionKey: overrides.sessionKey ?? WORKER,
      idempotencyKey: "run-result:whk_abc",
      inputKind: "system",
      attempts: 10,
      availableAt: 0,
      createdAt: 0,
      updatedAt: 0,
      lastError: overrides.lastError ?? "ACP session respawn failed: computer offline",
      payload: {
        version: 1,
        steerMode: "interrupt",
        input: {
          kind: "system",
          type: "run-result",
          ...(overrides.origin === null ? {} : { origin: overrides.origin ?? "operator" }),
          ...(overrides.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
          ...(overrides.scheduledJobs ? { scheduledJobs: overrides.scheduledJobs } : {}),
          ...(overrides.scheduledJobMakers ? { scheduledJobMakers: overrides.scheduledJobMakers } : {}),
          text: "A run you started on another machine has reported back: it passed.",
          data: overrides.data ?? {
            source: "run-notice",
            endpointId: "whk_abc",
            status: "pass",
            check: "tsgo",
            runner: "runner-a",
            sha: "d170422dd8",
            rc: 0,
            log: "/logs/runner-a.log",
          },
        },
      },
    } as QueuedSessionInput;
  }

  it("goes to the session's lead as an interrupt notice with run facts, log path, and last error, once per drop", () => {
    const notice = runNoticeFailureLeadNotice({
      item: droppedRunNotice(),
      attempts: 10,
      leadSessionKey: LEAD,
      sessionLabel: "worker-1",
    });
    expect(notice).toMatchObject({
      sessionKey: LEAD,
      idempotencyKey: "d-run-1:run-notice-lead-failed",
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: SENDER_NOTICE_ENTRY_TYPE,
        severity: "warn",
        data: {
          source: "run-notice",
          deliveryId: "d-run-1",
          targetSessionKey: WORKER,
          endpointId: "whk_abc",
          status: "pass",
          attempts: 10,
        },
      },
    });
    expect(notice?.input.text).toContain(`A run notice for worker-1 (session ${WORKER}) could not be delivered`);
    expect(notice?.input.text).toContain("status pass, tsgo, on runner-a, at d170422dd8, exit code 0, notice whk_abc");
    expect(notice?.input.text).toContain("its turn failed 10 times and the notice was dropped");
    expect(notice?.input.text).toContain("(last error: ACP session respawn failed: computer offline)");
    expect(notice?.input.text).toContain("Run log: /logs/runner-a.log.");
    // Neither a run-result nor a team-chat user message, so its own drop can never recurse.
    expect(notice?.input).toMatchObject({ kind: "system", type: SENDER_NOTICE_ENTRY_TYPE });
    expect(notice?.input).not.toHaveProperty("teamChat");
  });

  it("carries the origin the failed notice carried", () => {
    const notice = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ origin: "hook" }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(notice?.input).toMatchObject({ kind: "system", origin: "hook" });
    expect(notice?.input.text).toContain("status pass, tsgo, on runner-a, at d170422dd8");
  });

  it("for a notice that carried no origin, leaves out the poster's label, runner and log, and still wakes the lead", () => {
    const notice = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ origin: null }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(notice).toMatchObject({ sessionKey: LEAD, steerMode: "interrupt" });
    expect(notice?.input).not.toHaveProperty("origin");
    const text = notice?.input.text ?? "";
    expect(text).toContain("(status pass, at d170422dd8, exit code 0, notice whk_abc)");
    for (const posterField of ["tsgo", "runner-a", "/logs/runner-a.log", "Run log:"]) {
      expect(text).not.toContain(posterField);
    }
  });

  it.each([
    ["with an origin", "hook" as const],
    ["with no origin", null],
  ])("carries the failed notice's scheduled jobs and their makers, %s", (_case, origin) => {
    const makers = { "job-1": { makerSessionKey: "agent:main:worker-1" } };
    const notice = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ origin, scheduledJobs: ["job-1"], scheduledJobMakers: makers }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(notice?.input).toMatchObject({ scheduledJobs: ["job-1"], scheduledJobMakers: makers });
    if (origin) {
      expect(notice?.input).toMatchObject({ origin });
    } else {
      expect(notice?.input).not.toHaveProperty("origin");
    }
  });

  it("carries ownerAuthorityWithheld when the failed run notice withheld owner authority", () => {
    const withheld = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ origin: "operator", ownerAuthorityWithheld: true }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(withheld?.input).toMatchObject({
      origin: "operator",
      ownerAuthorityWithheld: true,
      data: { ownerAuthorityWithheld: true },
    });

    const plain = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ origin: "operator" }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(plain?.input).not.toHaveProperty("ownerAuthorityWithheld");
  });

  it("names a posted label with spaces hyphenated", () => {
    const read = readRunResult({ status: "fail", check: "tsgo check", runner: "runner-a" });
    if (!read.ok) {
      throw new Error(read.error);
    }
    const notice = runNoticeFailureLeadNotice({
      item: droppedRunNotice({ data: { source: "run-notice", endpointId: "whk_abc", ...read.result } }),
      attempts: 2,
      leadSessionKey: LEAD,
    });
    expect(notice?.input.text).toContain("status fail, tsgo-check, on runner-a");
    expect(notice?.input.text).not.toContain("tsgo check");
  });

  it("returns null when there is no lead, when the lead is the session itself, or for non-run-result input", () => {
    expect(
      runNoticeFailureLeadNotice({
        item: droppedRunNotice(),
        attempts: 3,
        leadSessionKey: undefined,
      }),
    ).toBeNull();
    expect(runNoticeFailureLeadNotice({ item: droppedRunNotice(), attempts: 3, leadSessionKey: WORKER })).toBeNull();
    expect(
      runNoticeFailureLeadNotice({
        item: droppedTeammateMessage(),
        attempts: 3,
        leadSessionKey: LEAD,
      }),
    ).toBeNull();
    const timer = {
      ...droppedRunNotice(),
      payload: { version: 1, input: { kind: "system", type: "timer-callback", text: "tick" } },
    } as QueuedSessionInput;
    expect(runNoticeFailureLeadNotice({ item: timer, attempts: 3, leadSessionKey: LEAD })).toBeNull();
  });
});

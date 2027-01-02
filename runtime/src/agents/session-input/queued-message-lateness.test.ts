import { describe, expect, it, vi } from "vitest";
import {
  applyEarlierMessagesWaiting,
  applyQueuedMessageLateness,
  logQueuedMessageLate,
  QUEUED_MESSAGE_LATE_AFTER_MS,
  queuedMessageSenderKey,
  SESSION_INPUT_LATE_EVENT,
} from "./queued-message-lateness.js";
import type { SessionInput } from "./types.js";

// T-7e2c9a14b5f3: on 2 Dec 2026 Moss's 11:34:11 Malta send to roller d92f021b
// waited 2 h 29 min across two restarts and arrived at 14:04:03 with no send
// time, no age, no restart flag, and no notice that later Moss sends had already
// been delivered.

const SENT_1134 = Date.parse("2026-12-02T10:34:11.520Z");
const SUPERSEDED_1358 = Date.parse("2026-12-02T12:58:51.230Z");
const BOOT_1403 = Date.parse("2026-12-02T13:03:44.000Z");
const DELIVERED_1404 = Date.parse("2026-12-02T13:04:03.523Z");

const MOSS = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ROLLER = "agent:daedalus:subagent:a2a-d92f021b-78d5-4116-b0fe-cba0a6d05934";

function teammateInput(origin?: "operator"): SessionInput {
  return {
    kind: "user",
    text: "Moss: #839 merged. Prep now on ef55ed27ca.",
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: MOSS,
      sourceChannel: "webchat",
      sourceTool: "teammate",
      ...(origin ? { origin } : {}),
    },
    teamChat: {
      record: {
        threadId: "b471b6eb-b7b3-49c7-a0ed-ce147a99db36",
        fromAgentId: "ops-manager",
        fromSessionKey: MOSS,
        toAgentId: "daedalus",
        toSessionKey: ROLLER,
        deliveryMode: "wake",
        direction: "incoming",
        replyId: "dce003ce-ac1e-41f0-9101-84a52ef3a36a",
      },
    },
  };
}

describe("applyQueuedMessageLateness", () => {
  it("prepends send time, age, restart flag and superseded time on the real 2 Dec replay shape without mutating provenance", () => {
    const original = teammateInput("operator");
    const result = applyQueuedMessageLateness({
      input: original,
      queuedAtMs: SENT_1134,
      nowMs: DELIVERED_1404,
      processStartedAtMs: BOOT_1403,
      supersededByAtMs: SUPERSEDED_1358,
    });

    expect(result.late).toEqual({
      sentAtMs: SENT_1134,
      sentAtIso: "2026-12-02T10:34:11.520Z",
      ageMs: DELIVERED_1404 - SENT_1134,
      ageLabel: "2 h 30 min",
      crossedRestart: true,
      superseded: true,
      supersededByAtMs: SUPERSEDED_1358,
      supersededByIso: "2026-12-02T12:58:51.230Z",
      fromSessionKey: MOSS,
    });
    expect(result.input.kind === "user" && result.input.text).toBe(
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); " +
        "crossed gateway restart; superseded by 2026-12-02T12:58:51.230Z message. " +
        "Verify it is still current before acting.]\n\n" +
        "Moss: #839 merged. Prep now on ef55ed27ca.",
    );
    expect(result.input.kind === "user" && result.input.inputProvenance).toEqual(
      original.kind === "user" ? original.inputProvenance : undefined,
    );
    expect(original.kind === "user" && original.text).toBe("Moss: #839 merged. Prep now on ef55ed27ca.");
  });

  it("reports non-restart wait (50 min) without a superseded clause when no later send from that sender landed", () => {
    const sent = Date.parse("2026-12-02T08:25:42.347Z");
    const delivered = sent + 50 * 60_000;
    const result = applyQueuedMessageLateness({
      input: teammateInput("operator"),
      queuedAtMs: sent,
      nowMs: delivered,
      processStartedAtMs: sent - 60_000,
    });

    expect(result.late).toMatchObject({
      crossedRestart: false,
      superseded: false,
      ageLabel: "50 min",
    });
    expect(result.input.kind === "user" && result.input.text).toContain(
      "[Delayed queued message: sent 2026-12-02T08:25:42.347Z (50 min ago); no gateway restart.",
    );
    expect(result.input.kind === "user" && result.input.text).not.toContain("superseded");
  });

  it("applies from 60 s of age and leaves fresh non-superseded sends untouched", () => {
    const input = teammateInput("operator");
    const fresh = applyQueuedMessageLateness({
      input,
      queuedAtMs: SENT_1134,
      nowMs: SENT_1134 + QUEUED_MESSAGE_LATE_AFTER_MS - 1,
      processStartedAtMs: SENT_1134 - 1_000,
    });
    expect(fresh).toEqual({ input });

    const atThreshold = applyQueuedMessageLateness({
      input,
      queuedAtMs: SENT_1134,
      nowMs: SENT_1134 + QUEUED_MESSAGE_LATE_AFTER_MS,
      processStartedAtMs: SENT_1134 - 1_000,
    });
    expect(atThreshold.late?.ageLabel).toBe("1 min");
    expect(atThreshold.input.kind === "user" && atThreshold.input.text).toContain(
      "sent 2026-12-02T10:34:11.520Z (1 min ago)",
    );
  });

  it("still flags a message overtaken by a newer delivery from the same sender even under 60 s", () => {
    const input = teammateInput("operator");
    const overtaken = applyQueuedMessageLateness({
      input,
      queuedAtMs: SENT_1134,
      nowMs: SENT_1134 + 30_000,
      processStartedAtMs: SENT_1134 - 1_000,
      supersededByAtMs: SENT_1134 + 15_000,
    });
    expect(overtaken.late).toMatchObject({
      superseded: true,
      supersededByIso: "2026-12-02T10:34:26.520Z",
      ageLabel: "30 s",
    });
    expect(overtaken.input.kind === "user" && overtaken.input.text).toContain(
      "superseded by 2026-12-02T10:34:26.520Z message",
    );
  });

  it("ignores plain user messages, tools-load continuations, and system entries", () => {
    const plain: SessionInput = { kind: "user", text: "Hello from dashboard." };
    expect(
      applyQueuedMessageLateness({
        input: plain,
        queuedAtMs: SENT_1134,
        nowMs: DELIVERED_1404,
        processStartedAtMs: BOOT_1403,
      }),
    ).toEqual({ input: plain });

    const toolsContinuation: SessionInput = {
      kind: "user",
      text: "Continue after tools_load.",
      inputProvenance: {
        kind: "internal_system",
        sourceSessionKey: MOSS,
        sourceTool: "tools_load",
      },
      teamChat: {
        record: {
          threadId: "b471b6eb-b7b3-49c7-a0ed-ce147a99db36",
          fromAgentId: "ops-manager",
          fromSessionKey: MOSS,
          toAgentId: "daedalus",
          toSessionKey: ROLLER,
          deliveryMode: "wake",
          direction: "incoming",
        },
      },
    };
    expect(
      applyQueuedMessageLateness({
        input: toolsContinuation,
        queuedAtMs: SENT_1134,
        nowMs: DELIVERED_1404,
        processStartedAtMs: BOOT_1403,
      }),
    ).toEqual({ input: toolsContinuation });

    const unsetTimestamp = teammateInput("operator");
    expect(
      applyQueuedMessageLateness({
        input: unsetTimestamp,
        queuedAtMs: 0,
        nowMs: DELIVERED_1404,
        processStartedAtMs: BOOT_1403,
      }),
    ).toEqual({ input: unsetTimestamp });

    const sys: SessionInput = { kind: "system", type: "timer-callback", text: "Timer." };
    expect(
      applyQueuedMessageLateness({
        input: sys,
        queuedAtMs: SENT_1134,
        nowMs: DELIVERED_1404,
        processStartedAtMs: BOOT_1403,
      }),
    ).toEqual({ input: sys });
  });

  it("extracts sender key for inter_session and incoming teamChat rows only", () => {
    expect(queuedMessageSenderKey(teammateInput("operator"))).toBe(MOSS);
    expect(queuedMessageSenderKey({ kind: "user", text: "hi" })).toBeUndefined();
    expect(queuedMessageSenderKey({ kind: "system", type: "timer-callback", text: "t" })).toBeUndefined();
  });

  it("logs evt=session-input-late with ids, timestamps and flags only, never the message text", () => {
    const info = vi.fn();
    const { late } = applyQueuedMessageLateness({
      input: teammateInput("operator"),
      queuedAtMs: SENT_1134,
      nowMs: DELIVERED_1404,
      processStartedAtMs: BOOT_1403,
      supersededByAtMs: SUPERSEDED_1358,
    });
    expect(late).toBeDefined();
    logQueuedMessageLate({
      deliveryId: "29b78a5d-93dd-4fd9-b2ba-e91cc7aefdf1",
      sessionKey: ROLLER,
      late: late!,
      logger: { info },
    });
    expect(info).toHaveBeenCalledOnce();
    const line = String(info.mock.calls[0]?.[0]);
    expect(line).toContain(`evt=${SESSION_INPUT_LATE_EVENT} `);
    expect(line).toContain("deliveryId=29b78a5d-93dd-4fd9-b2ba-e91cc7aefdf1");
    expect(line).toContain(`sessionKey=${ROLLER}`);
    expect(line).toContain("sentAt=2026-12-02T10:34:11.520Z");
    expect(line).toContain(`ageMs=${DELIVERED_1404 - SENT_1134}`);
    expect(line).toContain("crossedRestart=true");
    expect(line).toContain("superseded=true");
    expect(line).toContain("supersededByAt=2026-12-02T12:58:51.230Z");
    expect(line).toContain(`fromSessionKey=${MOSS}`);
    expect(line).not.toContain("ef55ed27ca");
  });
});

describe("applyEarlierMessagesWaiting", () => {
  const OLDEST = Date.parse("2026-12-30T19:37:36.000Z");
  const textOf = (input: SessionInput) => (input.kind === "user" ? input.text : "");

  it("puts a line with the number and the oldest send time in front of the text, for one and for several", () => {
    const one = applyEarlierMessagesWaiting(teammateInput(), { count: 1, oldestAtMs: OLDEST });
    expect(textOf(one)).toBe(
      "[Earlier message waiting: 1 earlier message from this sender (sent 2026-12-30T19:37:36.000Z) was still waiting when this one was passed on. If you haven't had it yet, it comes separately.]\n\n" +
        textOf(teammateInput()),
    );
    const several = applyEarlierMessagesWaiting(teammateInput(), { count: 3, oldestAtMs: OLDEST });
    expect(textOf(several)).toContain(
      "[Earlier message waiting: 3 earlier messages from this sender (the oldest sent 2026-12-30T19:37:36.000Z) were still waiting when this one was passed on. Any you haven't had yet come separately.]",
    );
  });

  it("leaves the input as it is when nothing waits, and for anything but a team message", () => {
    const input = teammateInput();
    expect(applyEarlierMessagesWaiting(input)).toBe(input);
    const plain: SessionInput = { kind: "user", text: "typed by a person" };
    expect(applyEarlierMessagesWaiting(plain, { count: 2, oldestAtMs: OLDEST })).toBe(plain);
    const system: SessionInput = { kind: "system", type: "gateway-restart", text: "Continue." };
    expect(applyEarlierMessagesWaiting(system, { count: 2, oldestAtMs: OLDEST })).toBe(system);
  });

  it("does not mutate the input, and sits in front of a delayed-message banner", () => {
    const input = teammateInput();
    const delayed = applyQueuedMessageLateness({
      input,
      queuedAtMs: SENT_1134,
      nowMs: DELIVERED_1404,
      processStartedAtMs: BOOT_1403,
      supersededByAtMs: SUPERSEDED_1358,
    }).input;
    const both = applyEarlierMessagesWaiting(delayed, { count: 1, oldestAtMs: OLDEST });
    expect(textOf(both)).toMatch(/^\[Earlier message waiting: .*\]\n\n\[Delayed queued message: sent /);
    expect(textOf(input)).toBe("Moss: #839 merged. Prep now on ef55ed27ca.");
  });

  it("never carries the waiting message's words: only a count and a time are given to it", () => {
    const line = textOf(applyEarlierMessagesWaiting(teammateInput(), { count: 1, oldestAtMs: OLDEST })).split(
      "\n\n",
    )[0];
    expect(line).not.toContain("ef55ed27ca");
    expect(line).toMatch(/^\[Earlier message waiting: 1 earlier message from this sender \(sent \d{4}-[^)]*\)/);
  });
});

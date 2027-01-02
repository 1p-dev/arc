import { describe, expect, it } from "vitest";
import {
  applyEarlierMessagesWaiting,
  applyQueuedMessageLateness,
} from "../agents/session-input/queued-message-lateness.js";
import { applyTimerCallbackLateness } from "../agents/session-input/timer-callback-lateness.js";
import type { SessionInput } from "../agents/session-input/types.js";
import {
  stripDelayedQueuedMessageBanner,
  stripLateTimerCallbackBanner,
  stripRuntimeLatenessBanner,
  stripTranscriptMessageLatenessBanner,
} from "./lateness-banner-strip.js";

const SENT = Date.parse("2026-12-02T10:34:11.520Z");
const SUPERSEDED = Date.parse("2026-12-02T12:58:51.230Z");
const BOOT = Date.parse("2026-12-02T13:03:44.000Z");
const DELIVERED = Date.parse("2026-12-02T13:04:03.523Z");
const DUE = Date.parse("2026-11-20T10:18:00.000Z");

function interSessionInput(text: string): SessionInput {
  return {
    kind: "user",
    text,
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: "agent:planner:main",
      sourceChannel: "webchat",
      sourceTool: "teammate",
    },
  };
}

describe("stripRuntimeLatenessBanner", () => {
  it("strips every banner variant emitted by applyQueuedMessageLateness while keeping the message unchanged for the agent", () => {
    const body = "Please send the updated quarterly invoice before noon.";
    const variants = [
      // Crossed restart + superseded + hours & minutes
      applyQueuedMessageLateness({
        input: interSessionInput(body),
        queuedAtMs: SENT,
        nowMs: DELIVERED,
        processStartedAtMs: BOOT,
        supersededByAtMs: SUPERSEDED,
      }).input,
      // No restart, minutes only
      applyQueuedMessageLateness({
        input: interSessionInput(body),
        queuedAtMs: SENT,
        nowMs: SENT + 50 * 60_000,
        processStartedAtMs: SENT - 60_000,
      }).input,
      // Exact hours (no minutes)
      applyQueuedMessageLateness({
        input: interSessionInput(body),
        queuedAtMs: SENT,
        nowMs: SENT + 2 * 60 * 60_000,
        processStartedAtMs: SENT + 1_000,
      }).input,
      // Superseded under 60s (seconds label)
      applyQueuedMessageLateness({
        input: interSessionInput(body),
        queuedAtMs: SENT,
        nowMs: SENT + 30_000,
        processStartedAtMs: SENT - 1_000,
        supersededByAtMs: SENT + 15_000,
      }).input,
    ];

    for (const input of variants) {
      expect(input.kind).toBe("user");
      const raw = input.text;
      // The agent still receives the full banner line.
      expect(raw.startsWith("[Delayed queued message: sent ")).toBe(true);
      expect(stripDelayedQueuedMessageBanner(raw)).toBe(body);
      expect(stripRuntimeLatenessBanner(raw)).toBe(body);
      // session_index stores takeLines(..., 4), which collapses the blank line to a single \n.
      const singleNewline = raw.replace("\n\n", "\n");
      expect(stripRuntimeLatenessBanner(singleNewline)).toBe(body);
    }
  });

  it("strips every banner variant emitted by applyTimerCallbackLateness", () => {
    const body = "Check whether the webhook finished.";
    const variants = [
      // No firedAtMs
      applyTimerCallbackLateness(
        { kind: "system", type: "timer-callback", text: body, data: { timerId: "t-1", scheduledAtMs: DUE } },
        DUE + 18 * 60_000,
      ).input,
      // Fired on time, waited for chat
      applyTimerCallbackLateness(
        {
          kind: "system",
          type: "timer-callback",
          text: body,
          data: { timerId: "t-2", scheduledAtMs: DUE, firedAtMs: DUE + 2_000 },
        },
        DUE + 18 * 60_000 + 11_000,
      ).input,
      // Scheduler fired late + load governor deferral
      applyTimerCallbackLateness(
        {
          kind: "system",
          type: "timer-callback",
          text: body,
          data: {
            timerId: "t-3",
            scheduledAtMs: DUE,
            firedAtMs: DUE + 15 * 60_000,
            deferredByLoadGovernor: "memory-high",
          },
        },
        DUE + 15 * 60_000 + 5_000,
      ).input,
    ];

    for (const input of variants) {
      const raw = input.text;
      expect(raw.startsWith("[Late timer callback: due at ")).toBe(true);
      expect(stripLateTimerCallbackBanner(raw)).toBe(body);
      expect(stripRuntimeLatenessBanner(raw)).toBe(body);
      expect(stripRuntimeLatenessBanner(raw.replace("\n\n", "\n"))).toBe(body);
    }
  });

  it("leaves non-exact, mid-message, and standalone pasted banner lines untouched", () => {
    const exactBanner =
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (50 min ago); no gateway restart. Verify it is still current before acting.]";
    const exactTimerBanner =
      "[Late timer callback: due at 2026-11-20T10:18:00.000Z, delivered 18 min late. It fired on time and waited 18 min for this chat's turn to end.]";

    const kept = [
      exactBanner,
      exactTimerBanner,
      `I saw ${exactBanner} in the preview.`,
      `Note:\n${exactBanner}\n\nHello`,
      "[Delayed queued message: sent yesterday; no gateway restart. Verify it is still current before acting.]\n\nHello",
      "[Late timer callback: due soon, delivered late.]\n\nCheck now.",
    ];

    for (const sample of kept) {
      expect(stripRuntimeLatenessBanner(sample)).toBe(sample);
    }
  });
});

describe("stripTranscriptMessageLatenessBanner", () => {
  const delayed = applyQueuedMessageLateness({
    input: interSessionInput("Ship the release notes."),
    queuedAtMs: SENT,
    nowMs: SENT + 50 * 60_000,
    processStartedAtMs: SENT - 60_000,
  }).input.text;

  const lateTimer = applyTimerCallbackLateness(
    {
      kind: "system",
      type: "timer-callback",
      text: "Check the deploy.",
      data: { timerId: "t-1", scheduledAtMs: DUE, firedAtMs: DUE + 2_000 },
    },
    DUE + 18 * 60_000,
  ).input.text;

  it("strips delayed banner only when the runtime recorded inter_session or incoming teamChat", () => {
    expect(
      stripTranscriptMessageLatenessBanner(
        { role: "user", provenance: { kind: "inter_session", sourceSessionKey: "agent:planner:main" } },
        delayed,
      ),
    ).toBe("Ship the release notes.");

    expect(stripTranscriptMessageLatenessBanner({ role: "user", teamChat: { direction: "incoming" } }, delayed)).toBe(
      "Ship the release notes.",
    );
  });

  it("keeps a person's pasted banner verbatim when the transcript row has no inter-session provenance", () => {
    expect(stripTranscriptMessageLatenessBanner({ role: "user" }, delayed)).toBe(delayed);
    expect(stripTranscriptMessageLatenessBanner({ role: "user", provenance: { kind: "external_user" } }, delayed)).toBe(
      delayed,
    );
    expect(stripTranscriptMessageLatenessBanner({ role: "user", teamChat: { direction: "outgoing" } }, delayed)).toBe(
      delayed,
    );
    expect(
      stripTranscriptMessageLatenessBanner(
        {
          role: "user",
          provenance: { kind: "internal_system", sourceTool: "tools_load" },
          teamChat: { direction: "incoming" },
        },
        delayed,
      ),
    ).toBe(delayed);
    expect(stripTranscriptMessageLatenessBanner({ role: "assistant" }, delayed)).toBe(delayed);
  });

  it("strips late timer banner only when the runtime recorded a timer-callback system entry", () => {
    expect(
      stripTranscriptMessageLatenessBanner(
        { role: "user", playerOneSystem: { type: "timer-callback", data: { lateMs: 1_080_000 } } },
        lateTimer,
      ),
    ).toBe("Check the deploy.");
    expect(
      stripTranscriptMessageLatenessBanner(
        { role: "user", provenance: { kind: "internal_system", sourceTool: "timer-callback" } },
        lateTimer,
      ),
    ).toBe("Check the deploy.");
    expect(stripTranscriptMessageLatenessBanner({ role: "user" }, lateTimer)).toBe(lateTimer);
  });
});

describe("the earlier message waiting line", () => {
  const body = "Release now.";
  const waiting = { count: 1, oldestAtMs: Date.parse("2026-12-30T19:37:36.000Z") };

  it("comes off a preview and a transcript row, alone or in front of a delayed banner, and the agent's text keeps it", () => {
    const withLine = applyEarlierMessagesWaiting(interSessionInput(body), waiting);
    const both = applyEarlierMessagesWaiting(
      applyQueuedMessageLateness({
        input: interSessionInput(body),
        queuedAtMs: SENT,
        nowMs: DELIVERED,
        processStartedAtMs: BOOT,
        supersededByAtMs: SUPERSEDED,
      }).input,
      { count: 3, oldestAtMs: waiting.oldestAtMs },
    );
    for (const input of [withLine, both]) {
      if (input.kind !== "user") {
        throw new Error("expected a user input");
      }
      expect(input.text).toContain("[Earlier message waiting: ");
      expect(stripRuntimeLatenessBanner(input.text)).toBe(body);
      expect(stripDelayedQueuedMessageBanner(input.text, { allowEmptyRemainder: true })).toBe(body);
      expect(
        stripTranscriptMessageLatenessBanner({ role: "user", provenance: { kind: "inter_session" } }, input.text),
      ).toBe(body);
    }
  });

  it("stays when a person pasted only the line, and a message with no mark is not touched", () => {
    const withLine = applyEarlierMessagesWaiting(interSessionInput(body), waiting);
    const line = withLine.kind === "user" ? withLine.text.split("\n\n")[0] : "";
    expect(stripDelayedQueuedMessageBanner(line)).toBe(line);
    expect(stripDelayedQueuedMessageBanner(`${line}\n\n`)).toBe(`${line}\n\n`);
    expect(stripRuntimeLatenessBanner(`Saw ${line} in the list.`)).toBe(`Saw ${line} in the list.`);
    expect(stripTranscriptMessageLatenessBanner({ role: "user" }, `${line}\n\n${body}`)).toBe(`${line}\n\n${body}`);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../../arc-live/events.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { asksForAnswer, isOperatorQuestion } from "./question.js";
import {
  askOperator,
  cancelOperatorRequest,
  notifyOperator,
  respondToOperatorRequest,
  timeoutPastDeadline,
} from "./registry.js";

/**
 * What the operator inbox means by a question, and that the pages showing an
 * arc hear when one changes (`arc.changed`, reason `question`): asked,
 * answered, cancelled and expired, on the real registry over an in-memory
 * database.
 */

const CHAT = "agent:main:subagent:w1";

describe("what is a question for the operator", () => {
  it.each([
    ["a pending ask", { status: "pending" as const }, true],
    ["a pending ask stored before the column existed", { status: "pending" as const, expectReply: undefined }, true],
    ["a pending bell, which expects no reply", { status: "pending" as const, expectReply: false }, false],
    [
      "a pending one-click nudge",
      { status: "pending" as const, action: { kind: "open_path" as const, path: "/x" } },
      false,
    ],
    ["an answered ask", { status: "answered" as const }, false],
    ["a cancelled ask", { status: "cancelled" as const }, false],
    ["an expired ask", { status: "timed_out" as const }, false],
  ])("%s: %s", (_what, request, expected) => {
    expect(isOperatorQuestion(request)).toBe(expected);
  });

  it("asks for an answer whatever its status, so a settled question still counts as one to tell the pages of", () => {
    expect(asksForAnswer({})).toBe(true);
    expect(asksForAnswer({ expectReply: false })).toBe(false);
    expect(asksForAnswer({ action: { kind: "restore_settings" } })).toBe(false);
  });
});

describe("the arc pages hear when a question changes", () => {
  let heard: ArcChangedPayload[] = [];
  let off: () => void = () => undefined;

  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
    heard = [];
    off = onArcChanged((change) => heard.push(change));
  });

  afterEach(() => {
    off();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });

  const asked = () => heard.filter((change) => change.what === "session" && change.reason === "question");

  it("names the asking chat, once, when its question is asked and when it is answered", async () => {
    const { requestId } = await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    expect(asked()).toEqual([{ what: "session", sessionKey: CHAT, reason: "question", ts: expect.any(Number) }]);

    await respondToOperatorRequest({ requestId, answer: "yes", via: "in-app" });
    expect(asked().map((change) => change.what === "session" && change.sessionKey)).toEqual([CHAT, CHAT]);
  });

  it("says so again when the question is cancelled from the bell", async () => {
    const { requestId } = await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    await cancelOperatorRequest({ requestId, reason: "dismissed_by_operator" });
    expect(asked()).toHaveLength(2);
  });

  it("says so when the question expires with no answer", async () => {
    await askOperator({
      question: "Ship it?",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      timeoutMs: -1_000,
    });
    await timeoutPastDeadline();
    expect(asked()).toHaveLength(2);
  });

  it("says nothing for a notice, a question from no chat, a flow's question or a nudge", async () => {
    await notifyOperator({ message: "build done", source: { kind: "agent", agentId: "main", sessionKey: CHAT } });
    await askOperator({ question: "No chat?", source: { kind: "agent", agentId: "main" } });
    await askOperator({
      question: "Flow?",
      source: { kind: "flow", runId: "r", dispatchId: "d", stepName: "s" },
    });
    await askOperator({
      question: "Look",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      action: { kind: "open_path", path: "/x" },
    });
    expect(asked()).toEqual([]);
  });

  it("carries the asking chat's key and no question text", async () => {
    await askOperator({
      question: "Is the launch code 0000?",
      context: "private detail",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    expect(JSON.stringify(asked())).not.toContain("launch code");
    expect(JSON.stringify(asked())).not.toContain("private detail");
  });
});

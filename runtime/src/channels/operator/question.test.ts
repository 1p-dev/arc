import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../../arc-live/events.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { asksForAnswer, isOperatorQuestion } from "./question.js";
import {
  askOperator,
  cancelOperatorRequest,
  cancelPromptsForFlowRun,
  claimOperatorRequestAction,
  closeOperatorRequest,
  dismissOperatorRequest,
  finaliseOperatorRequestAction,
  notifyOperator,
  respondToOperatorRequest,
  timeoutPastDeadline,
  updateOperatorQuestionText,
} from "./registry.js";

/**
 * What the operator inbox means by a question, that the pages showing an arc
 * hear when one changes (`arc.changed`, reason `question`): asked, answered,
 * cancelled and expired, and that an open Inbox list hears every other entry
 * change too (`what: "inbox"`), on the real registry over an in-memory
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

  it("tells no chat's arc of a notice, a question from no chat, a flow's question or a nudge", async () => {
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

describe("an open Inbox list hears every entry change, from a chat or not", () => {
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

  // What the Inbox re-reads on (ui lib/inbox `isRereadChange`, Live arc inbox.js `onChanged`).
  const inboxHears = () => heard.filter((change) => "reason" in change && change.reason === "question");
  const inbox = () => heard.filter((change) => change.what === "inbox");

  it("hears a question from no chat asked and closed, naming no chat and no arc", async () => {
    const { requestId } = await askOperator({ question: "No chat?", source: { kind: "agent", agentId: "main" } });
    expect(inbox()).toEqual([{ what: "inbox", reason: "question", ts: expect.any(Number) }]);

    const closed = await closeOperatorRequest({ requestId, outcome: "done elsewhere" });
    expect(closed.ok).toBe(true);
    expect(inbox()).toHaveLength(2);
    expect(inboxHears()).toHaveLength(2);
    expect(heard.some((change) => change.what === "session")).toBe(false);
  });

  it("hears a notice from a chat created and closed, naming the chat but never as its arc's change", async () => {
    const { requestId } = await notifyOperator({
      message: "build done",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    // A notice is filed and settled at once (`notifyOperator`), so its arrival may be told more than once.
    const arrived = inbox().length;
    expect(arrived).toBeGreaterThan(0);

    const closed = await closeOperatorRequest({ requestId, outcome: "seen" });
    expect(closed.ok).toBe(true);
    expect(inbox().slice(arrived)).toEqual([
      { what: "inbox", reason: "question", sessionKey: CHAT, ts: expect.any(Number) },
    ]);
    expect(heard.every((change) => change.what === "inbox" && change.sessionKey === CHAT)).toBe(true);
  });

  it("hears a notice from no chat dismissed", async () => {
    const { requestId } = await notifyOperator({
      message: "nightly green",
      source: { kind: "agent", agentId: "main" },
    });
    const arrived = inbox().length;
    expect(arrived).toBeGreaterThan(0);
    const dismissed = await dismissOperatorRequest({ requestId, via: "in-app" });
    expect(dismissed.ok).toBe(true);
    expect(inbox().slice(arrived)).toEqual([{ what: "inbox", reason: "question", ts: expect.any(Number) }]);
  });

  it("hears a flow's questions cancelled with their run", async () => {
    await askOperator({
      question: "Deploy?",
      source: { kind: "flow", runId: "run-9", dispatchId: "d", stepName: "s" },
    });
    const { cancelled } = await cancelPromptsForFlowRun("run-9", "flow_cancelled");
    expect(cancelled).toBe(1);
    expect(inbox()).toHaveLength(2);
  });

  it("hears a nudge closed when its action is opened", async () => {
    const { requestId } = await askOperator({
      question: "Look",
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
      action: { kind: "open_path", path: "/x" },
    });
    const claim = claimOperatorRequestAction({ requestId });
    if (!claim.ok) {
      throw new Error(`no claim: ${claim.error}`);
    }
    const lease = claim.claim.claimToken; // secret-scan-ok -- short-lived action lease from the test's own claim
    expect(await finaliseOperatorRequestAction({ requestId, claimToken: lease })).toEqual({
      ok: true,
    });
    expect(inbox()).toHaveLength(2);
  });

  it("hears a body edit of an entry from no chat, and nothing for the same body again", async () => {
    const { requestId } = await askOperator({
      question: "Read the brief?",
      body: { markdown: "first" },
      source: { kind: "agent", agentId: "main" },
    });
    const asked = inbox().length;
    expect(updateOperatorQuestionText({ requestId, body: { markdown: "second" } }).ok).toBe(true);
    expect(inbox()).toHaveLength(asked + 1);
    expect(updateOperatorQuestionText({ requestId, body: { markdown: "second" } })).toMatchObject({
      ok: true,
      revision: 2,
    });
    expect(inbox()).toHaveLength(asked + 1);
  });
});

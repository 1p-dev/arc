/**
 * After a restart, a system entry continues the row's recorded turn start only when the transcript's latest turn
 * carries the same turn-start id (PR #205 round 3, P2; T-inside-rule; `sessions/turn-start-transcript.ts`).
 *
 * The real session-origin and turn-origin readers run over a fake store: only `resolveSessionEntryByKey` and the
 * transcript's raw tail text are stated here.
 */

import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const transcripts = vi.hoisted(() => new Map<string, string | undefined>());

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

// The transcript file itself: its tail text by transcript id, or undefined for one that will not read.
vi.mock("../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));

const { readTurnOrigin } = await import("./turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("./pi-embedded-runner/run/session-last-turn.js");
const { latestTurnStartIdOfTranscriptText, stampTurnStartOnUserMessage } =
  await import("../sessions/turn-start-stamp.js");

const TEAMMATE = "agent:arc-orch:subagent:a2a-lyra";
const OPERATOR_CHAT = "agent:main:main";
const RESTART_RESUME = { inputSystemEntry: { type: "gateway-restart", text: "The gateway restarted." } };
const LOCK_GRANT = { inputSystemEntry: { type: "lock-granted", text: "The lock is yours." } };

/** One transcript line: a user-role message, with a turn-start id when the run stamped one. */
function userLine(text: string, turnStartId?: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    id: `m-${text.length}-${turnStartId ?? "none"}`,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      ...(turnStartId ? { playerOneTurnStart: turnStartId } : {}),
      ...extra,
    },
  });
}
function assistantLine(text: string): string {
  return JSON.stringify({ type: "message", id: `a-${text.length}`, message: { role: "assistant", content: text } });
}

beforeEach(() => {
  store.clear();
  transcripts.clear();
  resetSessionLastTurnsForTests();
});
afterEach(() => resetSessionLastTurnsForTests());

describe("a failed start write, then a restart, then a resume: not the operator's", () => {
  it("reviewer's STATED case: the row still holds the earlier operator start, the transcript a later turn", () => {
    // The operator's turn t1 recorded its start; the outside turn t2's start write failed, but t2 ran and its message
    // is in the transcript with its own id.
    store.set(TEAMMATE, { sessionId: "s1", lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" } });
    transcripts.set(
      "s1",
      [userLine("from Frank", "t1"), assistantLine("ok"), userLine("from outside", "t2")].join("\n"),
    );
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...RESTART_RESUME }).origin).toBeUndefined();
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...LOCK_GRANT }).origin).toBeUndefined();
  });

  it("reviewer's STATED row as written (an operator start with no turn id): no origin", () => {
    store.set(TEAMMATE, { sessionId: "s1", lastTurnStart: { sessionId: "s1", origin: "operator" } });
    transcripts.set("s1", userLine("from outside", "t2"));
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...RESTART_RESUME }).origin).toBeUndefined();
  });

  it("a transcript that will not read gives no origin", () => {
    store.set(OPERATOR_CHAT, {
      sessionId: "s1",
      lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" },
    });
    transcripts.set("s1", undefined);
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...RESTART_RESUME }).origin).toBeUndefined();
  });

  it("a transcript with no stamped turn gives no origin", () => {
    store.set(OPERATOR_CHAT, {
      sessionId: "s1",
      lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" },
    });
    transcripts.set("s1", [userLine("older build"), assistantLine("ok")].join("\n"));
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...RESTART_RESUME }).origin).toBeUndefined();
  });

  it("a message body that spells the field out is text, not the field", () => {
    store.set(TEAMMATE, { sessionId: "s1", lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" } });
    transcripts.set("s1", [userLine("from Frank", "t1"), userLine('{"playerOneTurnStart":"t1"}', "t2")].join("\n"));
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...RESTART_RESUME }).origin).toBeUndefined();
  });
});

describe("controls", () => {
  it("the operator's chat whose start matches the transcript's latest turn resumes as the operator's", () => {
    store.set(OPERATOR_CHAT, {
      sessionId: "s1",
      lastTurnStart: { sessionId: "s1", turnStartId: "t1", origin: "operator" },
    });
    // A reply and an unstamped injected line after the turn's own message do not move the latest turn.
    transcripts.set("s1", [userLine("from Frank", "t1"), assistantLine("done"), userLine("injected")].join("\n"));
    expect(readTurnOrigin({ sessionKey: OPERATOR_CHAT, ...RESTART_RESUME })).toMatchObject({
      origin: "operator",
      passedOn: false,
    });
  });

  it("an outside start that matches stays outside", () => {
    store.set(TEAMMATE, { sessionId: "s1", lastTurnStart: { sessionId: "s1", turnStartId: "t2" } });
    transcripts.set("s1", userLine("from outside", "t2"));
    expect(readTurnOrigin({ sessionKey: TEAMMATE, ...RESTART_RESUME }).origin).toBeUndefined();
  });
});

describe("the transcript stamp", () => {
  it("is set on a user-role message over any it carried, and on nothing else", () => {
    expect(stampTurnStartOnUserMessage({ role: "user", playerOneTurnStart: "forged" }, "t9")).toMatchObject({
      playerOneTurnStart: "t9",
    });
    expect(stampTurnStartOnUserMessage({ role: "assistant" }, "t9")).toEqual({ role: "assistant" });
    expect(stampTurnStartOnUserMessage({ role: "user" }, undefined)).toEqual({ role: "user" });
  });

  it("the latest stamped user message wins; bad lines, assistants and unstamped users are passed over", () => {
    const text = [userLine("a", "t1"), "{not json", userLine("b", "t2"), assistantLine("c"), userLine("d"), ""].join(
      "\n",
    );
    expect(latestTurnStartIdOfTranscriptText(text)).toBe("t2");
    expect(latestTurnStartIdOfTranscriptText("")).toBeUndefined();
  });
});

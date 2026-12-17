import { describe, expect, it } from "vitest";
import {
  NO_REPLY_RUNS,
  REPLY_END_HOLD_MS,
  REPLY_SIGN_CEILING_MS,
  REPLY_WAIT_GRACE_MS,
  agentRunSignal,
  chatActiveRunId,
  chatEndedRunId,
  dropRunsEndedBefore,
  markReplyRunEnded,
  markReplyRunStarted,
  nextReplyWorkChangeAt,
  noteReplyRunWork,
  replyWorkOf,
} from "./reply-work";

// The frames as the gateway broadcasts them (runtime/src/gateway/server-chat.ts): `agent` lifecycle and stream frames
// carry the chat-linked run id (`eventRunId`), and `chat` frames the same id (`clientRunId`).
const RUN = "cebce0b3-6479-4753-b4d1-fadf453abd6c";
const SESSION = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const lifecycle = (phase: string, data: Record<string, unknown> = {}) => ({
  runId: RUN,
  seq: 1,
  stream: "lifecycle",
  ts: 1797500772000,
  sessionKey: SESSION,
  data: { phase, ...data },
});
const chatFrame = (state: string) => ({ runId: RUN, sessionKey: SESSION, seq: 7, state, ...(state === "error" ? { errorMessage: "boom" } : {}) });

describe("reply-work: reading the reply run's frames", () => {
  it("reads the lifecycle start and a streamed step as started, and the lifecycle end or a final error as ended", () => {
    expect(agentRunSignal(lifecycle("start", { startedAt: 1797500772000 }))).toEqual({ runId: RUN, signal: "started" });
    expect(agentRunSignal({ runId: RUN, seq: 2, stream: "assistant", ts: 1, sessionKey: SESSION, data: { text: "Here", delta: "Here" } })).toEqual({ runId: RUN, signal: "started" });
    expect(agentRunSignal({ runId: RUN, seq: 3, stream: "tool", ts: 1, sessionKey: SESSION, data: { phase: "start", name: "exec" } })).toEqual({ runId: RUN, signal: "started" });
    expect(agentRunSignal(lifecycle("end", { stopReason: "stop" }))).toEqual({ runId: RUN, signal: "ended" });
    expect(agentRunSignal(lifecycle("error", { error: "boom" }))).toEqual({ runId: RUN, signal: "ended" });
  });

  it("does not end on an attempt a retry or fallback still owns, nor on a lane's queued notice", () => {
    expect(agentRunSignal(lifecycle("attempt_error"))).toBeNull();
    expect(agentRunSignal(lifecycle("error", { fallbackPending: true }))).toBeNull();
    expect(agentRunSignal(lifecycle("queued"))).toBeNull();
    expect(agentRunSignal(lifecycle("fallback"))).toBeNull();
    expect(agentRunSignal({ stream: "lifecycle", data: { phase: "start" } })).toBeNull();
  });

  it("reads the chat final, aborted and error as the end, and a delta as work", () => {
    expect(chatEndedRunId(chatFrame("final"))).toBe(RUN);
    expect(chatEndedRunId({ runId: RUN, sessionKey: SESSION, seq: 7, state: "final", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } })).toBe(RUN);
    expect(chatEndedRunId(chatFrame("aborted"))).toBe(RUN);
    expect(chatEndedRunId(chatFrame("error"))).toBe(RUN);
    expect(chatEndedRunId(chatFrame("delta"))).toBeNull();
    expect(chatActiveRunId(chatFrame("delta"))).toBe(RUN);
    expect(chatActiveRunId(chatFrame("final"))).toBeNull();
  });
});

describe("reply-work: what the entry shows", () => {
  const t0 = 1797500702079;

  it("shows the plain sign at once, says it waits when the run has not started after the grace, and runs once it starts", () => {
    let runs = noteReplyRunWork(NO_REPLY_RUNS, RUN, t0);
    expect(replyWorkOf(runs, t0)).toBe("starting");
    expect(replyWorkOf(runs, t0 + REPLY_WAIT_GRACE_MS - 1)).toBe("starting");
    expect(nextReplyWorkChangeAt(runs, t0)).toBe(t0 + REPLY_WAIT_GRACE_MS);
    // Frank's 10:45 reply waited 70 s behind Mai's busy turn (17 Dec).
    expect(replyWorkOf(runs, t0 + 70_000)).toBe("waiting");
    runs = markReplyRunStarted(runs, RUN);
    expect(replyWorkOf(runs, t0 + 70_100)).toBe("running");
  });

  it("holds the sign after the run's end until a read that began after it, then shows nothing", () => {
    let runs = markReplyRunStarted(noteReplyRunWork(NO_REPLY_RUNS, RUN, t0), RUN);
    runs = markReplyRunEnded(runs, RUN, t0 + 38_000);
    expect(replyWorkOf(runs, t0 + 38_100)).toBe("running");
    // A read that began before the end does not carry its reply.
    expect(dropRunsEndedBefore(runs, t0 + 37_000)).toBe(runs);
    const after = dropRunsEndedBefore(runs, t0 + 38_400);
    expect(replyWorkOf(after, t0 + 38_500)).toBeNull();
  });

  it("ends even if no read ever brings the reply (a reply the thread fails to show): the hold runs out", () => {
    let runs = noteReplyRunWork(NO_REPLY_RUNS, RUN, t0);
    runs = markReplyRunEnded(runs, RUN, t0 + 15_000);
    expect(nextReplyWorkChangeAt(runs, t0 + 15_000)).toBe(t0 + 15_000 + REPLY_END_HOLD_MS);
    expect(replyWorkOf(runs, t0 + 15_000 + REPLY_END_HOLD_MS)).toBeNull();
  });

  it("stops by itself at the server's no-reply-yet point when the run's end never comes", () => {
    const runs = markReplyRunStarted(noteReplyRunWork(NO_REPLY_RUNS, RUN, t0), RUN);
    expect(replyWorkOf(runs, t0 + REPLY_SIGN_CEILING_MS - 1)).toBe("running");
    expect(nextReplyWorkChangeAt(runs, t0 + 60_000)).toBe(t0 + REPLY_SIGN_CEILING_MS);
    expect(replyWorkOf(runs, t0 + REPLY_SIGN_CEILING_MS)).toBeNull();
    expect(nextReplyWorkChangeAt(runs, t0 + REPLY_SIGN_CEILING_MS)).toBeNull();
  });

  it("runs while any of two replies runs, and keeps a tracked run's state when it is noted again", () => {
    let runs = noteReplyRunWork(NO_REPLY_RUNS, "run-a", t0);
    runs = markReplyRunStarted(runs, "run-a");
    runs = noteReplyRunWork(runs, "run-b", t0 + 5_000);
    expect(replyWorkOf(runs, t0 + 10_000)).toBe("running");
    expect(noteReplyRunWork(runs, "run-a", t0 + 9_000)).toBe(runs);
    runs = dropRunsEndedBefore(markReplyRunEnded(runs, "run-a", t0 + 20_000), t0 + 21_000);
    expect(replyWorkOf(runs, t0 + 21_000)).toBe("waiting");
  });

  it("ignores frames of runs it does not track", () => {
    const runs = noteReplyRunWork(NO_REPLY_RUNS, RUN, t0);
    expect(markReplyRunStarted(runs, "other")).toBe(runs);
    expect(markReplyRunEnded(runs, "other", t0)).toBe(runs);
    expect(noteReplyRunWork(runs, "", t0)).toBe(runs);
  });
});

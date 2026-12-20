import { describe, expect, it } from "vitest";
import {
  NO_REPLY_RUNS,
  REPLY_END_HOLD_MS,
  REPLY_SIGN_CEILING_MS,
  REPLY_WAIT_GRACE_MS,
  agentRunSignal,
  anotherRunAhead,
  chatActiveRunId,
  chatEndedRunId,
  dropRunsEndedBefore,
  markReplyRunAhead,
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

  it("shows the plain sign at once, says it waits only with another run ahead after the grace, and runs once it starts", () => {
    let runs = noteReplyRunWork(NO_REPLY_RUNS, RUN, t0);
    expect(replyWorkOf(runs, t0)).toBe("starting");
    // Not known to be queued: no timer to wait on, and the plain sign however long the start takes.
    expect(nextReplyWorkChangeAt(runs, t0)).toBe(t0 + REPLY_SIGN_CEILING_MS);
    expect(replyWorkOf(runs, t0 + 70_000)).toBe("starting");
    // Frank's 10:45 reply waited 70 s behind Mai's busy turn (17 Dec): another run was ahead of it.
    runs = markReplyRunAhead(runs, RUN, true);
    expect(replyWorkOf(runs, t0 + REPLY_WAIT_GRACE_MS - 1)).toBe("starting");
    expect(nextReplyWorkChangeAt(runs, t0)).toBe(t0 + REPLY_WAIT_GRACE_MS);
    expect(replyWorkOf(runs, t0 + 70_000)).toBe("waiting");
    runs = markReplyRunStarted(runs, RUN);
    expect(replyWorkOf(runs, t0 + 70_100)).toBe("running");
  });

  it("never says it waits for an idle agent whose run is slow to start (Roll 159: the start came at 2.4 s)", () => {
    const runs = markReplyRunAhead(noteReplyRunWork(NO_REPLY_RUNS, RUN, t0), RUN, false);
    expect(replyWorkOf(runs, t0 + 2_400)).toBe("starting");
    expect(replyWorkOf(markReplyRunStarted(runs, RUN), t0 + 2_400)).toBe("running");
    // A started run's word is the server's frame, not a late read's.
    expect(markReplyRunAhead(markReplyRunStarted(runs, RUN), RUN, true).get(RUN)?.ahead).toBe(false);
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

  it("says waiting while a newer reply is queued behind a running reply, and keeps a tracked run's state when noted again", () => {
    let runs = noteReplyRunWork(NO_REPLY_RUNS, "run-a", t0);
    runs = markReplyRunStarted(runs, "run-a");
    // The second reply queues behind the first, on the same session.
    runs = markReplyRunAhead(noteReplyRunWork(runs, "run-b", t0 + 5_000), "run-b", true);
    // Inside the second reply's grace window, keep the plain sign so a fast hand-over doesn't flash.
    expect(replyWorkOf(runs, t0 + 5_000 + REPLY_WAIT_GRACE_MS - 1)).toBe("running");
    // Past the grace window, the queued reply says waiting even while the earlier reply still runs.
    expect(replyWorkOf(runs, t0 + 5_000 + REPLY_WAIT_GRACE_MS)).toBe("waiting");
    expect(replyWorkOf(runs, t0 + 40_000)).toBe("waiting");
    expect(noteReplyRunWork(runs, "run-a", t0 + 9_000)).toBe(runs);
    // Still waiting across the earlier reply's end and drop, until the queued reply itself starts.
    runs = markReplyRunEnded(runs, "run-a", t0 + 60_000);
    expect(replyWorkOf(runs, t0 + 60_100)).toBe("waiting");
    runs = dropRunsEndedBefore(runs, t0 + 60_500);
    expect(replyWorkOf(runs, t0 + 60_500)).toBe("waiting");
    runs = markReplyRunStarted(runs, "run-b");
    expect(replyWorkOf(runs, t0 + 61_000)).toBe("running");
  });

  it("stays plain when a newer reply has nothing ahead, and runs if a newer reply started after an earlier unstarted one", () => {
    let runs = markReplyRunStarted(noteReplyRunWork(NO_REPLY_RUNS, "run-a", t0), "run-a");
    runs = markReplyRunAhead(noteReplyRunWork(runs, "run-b", t0 + 5_000), "run-b", false);
    expect(replyWorkOf(runs, t0 + 10_000)).toBe("running");

    // If an earlier run's start frame was missed, a newer run that has started still reads running.
    let missed = markReplyRunAhead(noteReplyRunWork(NO_REPLY_RUNS, "run-old", t0), "run-old", true);
    missed = markReplyRunStarted(noteReplyRunWork(missed, "run-new", t0 + 10_000), "run-new");
    expect(replyWorkOf(missed, t0 + 15_000)).toBe("running");
  });

  it("ignores frames of runs it does not track", () => {
    const runs = noteReplyRunWork(NO_REPLY_RUNS, RUN, t0);
    expect(markReplyRunStarted(runs, "other")).toBe(runs);
    expect(markReplyRunEnded(runs, "other", t0)).toBe(runs);
    expect(noteReplyRunWork(runs, "", t0)).toBe(runs);
  });
});

describe("reply-work: whether another run is ahead, from sessions.active", () => {
  // As `sessions.active` answers (runtime/src/gateway/server-methods/sessions.ts, listActiveSessionRuns).
  const active = (runs: Array<{ sessionKey: string; runId: string }>) => ({
    ts: 1797500702100,
    runs: runs.map((r, i) => ({
      sessionKey: r.sessionKey,
      sessionId: `sess-${i}`,
      runId: r.runId,
      agentId: "main",
      projectId: "default",
      startedAt: 1797500690000 + i,
      origin: "chat",
    })),
    queue: { budget: 4, reservedInteractive: 1, executing: runs.length, backgroundHeld: 0, holds: [], waiting: [] },
    resources: null,
  });

  it("is ahead when another run is going on the reply's own session", () => {
    expect(anotherRunAhead(active([{ sessionKey: SESSION, runId: "run-busy" }]), SESSION, RUN)).toBe(true);
  });

  it("is not ahead with nothing running, with only the reply's own run, or with runs of other chats", () => {
    expect(anotherRunAhead(active([]), SESSION, RUN)).toBe(false);
    expect(anotherRunAhead(active([{ sessionKey: SESSION, runId: RUN }]), SESSION, RUN)).toBe(false);
    expect(anotherRunAhead(active([{ sessionKey: "agent:lumi:aa:0b9d", runId: "run-other" }]), SESSION, RUN)).toBe(false);
  });

  it("matches the session however its case is written, and cannot tell from an answer with no run list", () => {
    expect(anotherRunAhead(active([{ sessionKey: SESSION.toUpperCase(), runId: "run-busy" }]), SESSION, RUN)).toBe(true);
    expect(anotherRunAhead({}, SESSION, RUN)).toBeNull();
    expect(anotherRunAhead(null, SESSION, RUN)).toBeNull();
  });
});

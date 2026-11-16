import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSessionCompacting, resetCompactingSessionsForTest } from "../gateway/session-activity.js";
import { onAgentEvent, resetAgentEventsForTest, type AgentEventPayload } from "../infra/agent-events.js";
import { resetCompactionActivityForTest } from "./compaction-activity.js";
import {
  applyCompactionReconciliation,
  COMPACTION_INTERRUPTED_BY_RESTART,
  decideCompactionRequest,
  latchCompactionRequest,
  mintCompactionEpisodeId,
  recordCompactionEdge,
  reconcileInterruptedCompactions,
  releaseCompactionRequest,
} from "./compaction-service.js";
import {
  appendCompactionStatusToTranscript,
  isOpenCompactionStatusState,
  COMPACTION_STATUS_STATE_VALUES,
} from "./compaction-status.js";

/**
 * The compaction episode as a durable, ordered sequence.
 *
 * The behaviour these pin is the operator's complaint of 2026-09-16: the chat
 * showed a floating "Compaction requested" pill, a thinker that should not have
 * been there, and a "Compacting the conversation" pill, none of which agreed
 * with each other and none of which survived a reload. The fix is that the
 * request is a durable entry like every other edge, that one service writes it
 * whoever asked, and that a second request joins the episode already running
 * instead of starting a rival one.
 */

const SESSION_KEY = "agent:main:aa:compaction-service";

let fixtureRoot: string;
let transcriptPath: string;

function writeTranscript(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "00000000-0000-4000-8000-00000000c0de",
    timestamp: new Date(0).toISOString(),
    cwd: path.dirname(file),
  });
  const first = JSON.stringify({
    type: "message",
    id: "00000001",
    parentId: null,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  });
  fs.writeFileSync(file, `${header}\n${first}\n`);
}

type StatusRow = {
  state: string;
  operationId: string;
  requestSource?: string;
  requestedBy?: string;
  requestedAt?: string;
  reason?: string;
};

/** Every compaction status entry in the transcript, in file order. */
function readStatusRows(file: string): StatusRow[] {
  const rows: StatusRow[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: { message?: { playerOneSystem?: { type?: string; data?: Record<string, unknown> } } };
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const meta = parsed.message?.playerOneSystem;
    if (meta?.type !== "compaction" || meta.data?.event !== "status") {
      continue;
    }
    rows.push(meta.data as unknown as StatusRow);
  }
  return rows;
}

beforeEach(() => {
  resetCompactingSessionsForTest();
  resetAgentEventsForTest();
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-service-"));
  transcriptPath = path.join(fixtureRoot, "session.jsonl");
  writeTranscript(transcriptPath);
});

afterEach(() => {
  resetCompactingSessionsForTest();
  resetCompactionActivityForTest();
  resetAgentEventsForTest();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("an edge is on disk before it is announced", () => {
  type Seen = { phase: string; completed?: boolean; rowsAtEmit: StatusRow[]; latchedAtEmit: boolean };

  /** Every live compaction signal, with what the transcript held at that instant. */
  function watchSignals(): { seen: Seen[]; stop: () => void } {
    const seen: Seen[] = [];
    const stop = onAgentEvent((event: AgentEventPayload) => {
      if (event.stream !== "compaction") {
        return;
      }
      const data = event.data as { phase: string; completed?: boolean };
      seen.push({
        phase: data.phase,
        completed: data.completed,
        rowsAtEmit: readStatusRows(transcriptPath),
        latchedAtEmit: isSessionCompacting(SESSION_KEY),
      });
    });
    return { seen, stop };
  }

  it("writes the completed entry, then emits the end signal", () => {
    // The mount-stability lane found the runtime emitting `chat.compaction.end`
    // BEFORE the completed row existed (run.ts overflow seam), so a client
    // that went to the transcript on the signal read a compaction still in
    // progress with an end already announced. The order is decided here, once.
    const { seen, stop } = watchSignals();
    try {
      recordCompactionEdge({
        writer: { transcriptPath, sessionKey: SESSION_KEY },
        sessionKey: SESSION_KEY,
        runId: "run-1",
        signalRunId: "run-1",
        operationId: "ep-1",
        state: "completed",
      });
    } finally {
      stop();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].phase).toBe("end");
    expect(seen[0].completed).toBe(true);
    expect(seen[0].rowsAtEmit.map((row) => [row.operationId, row.state])).toEqual([["ep-1", "completed"]]);
  });

  it("running: entry, then latch, then the start signal", () => {
    const { seen, stop } = watchSignals();
    try {
      recordCompactionEdge({
        writer: { transcriptPath, sessionKey: SESSION_KEY },
        sessionKey: SESSION_KEY,
        runId: "run-1",
        signalRunId: "run-1",
        operationId: "ep-1",
        state: "running",
      });
    } finally {
      stop();
    }
    expect(seen).toEqual([expect.objectContaining({ phase: "start", latchedAtEmit: true })]);
    expect(seen[0].rowsAtEmit.map((row) => row.state)).toEqual(["running"]);
    expect(isSessionCompacting(SESSION_KEY)).toBe(true);
  });

  it("every terminal edge clears the latch and ends the signal; only completed says so", () => {
    for (const state of ["cancelled", "failed", "skipped"] as const) {
      resetCompactingSessionsForTest();
      recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: `ep-${state}`, state: "running" });
      const { seen, stop } = watchSignals();
      try {
        recordCompactionEdge({
          writer: { transcriptPath, sessionKey: SESSION_KEY },
          sessionKey: SESSION_KEY,
          signalRunId: "run-1",
          operationId: `ep-${state}`,
          state,
        });
      } finally {
        stop();
      }
      expect(seen).toEqual([expect.objectContaining({ phase: "end", completed: false, latchedAtEmit: false })]);
      expect(seen[0].rowsAtEmit.at(-1)).toEqual(expect.objectContaining({ operationId: `ep-${state}`, state }));
    }
  });

  it("a request is never announced, and an edge with no signal run stays silent", () => {
    const { seen, stop } = watchSignals();
    try {
      recordCompactionEdge({
        writer: { transcriptPath, sessionKey: SESSION_KEY },
        signalRunId: "run-1",
        operationId: "ep-1",
        state: "requested",
        request: { requestSource: "user", requestedAt: new Date().toISOString() },
      });
      // The executor's engine path: the direct path underneath it signals, so
      // this edge must not, or one compaction announces itself twice.
      recordCompactionEdge({
        writer: { transcriptPath, sessionKey: SESSION_KEY },
        runId: "run-1",
        operationId: "ep-1",
        state: "running",
      });
    } finally {
      stop();
    }
    expect(seen).toEqual([]);
    expect(readStatusRows(transcriptPath).map((row) => row.state)).toEqual(["requested", "running"]);
  });

  it("with no writer, nothing is written and the latch and the signal still fire", () => {
    // The in-run seams under a legacy engine: the direct path owns the record.
    const { seen, stop } = watchSignals();
    try {
      recordCompactionEdge({ sessionKey: SESSION_KEY, signalRunId: "run-1", operationId: "ep-1", state: "running" });
    } finally {
      stop();
    }
    expect(readStatusRows(transcriptPath)).toEqual([]);
    expect(seen).toEqual([expect.objectContaining({ phase: "start", latchedAtEmit: true })]);
    // Control: the same fixture takes a write, so the empty read above is the
    // service declining, not the transcript being unwritable.
    recordCompactionEdge({ writer: { transcriptPath }, operationId: "control", state: "running" });
    expect(readStatusRows(transcriptPath)).toHaveLength(1);
  });

  it("the live-session writer lands the entry in the file before the signal too", () => {
    const sessionManager = SessionManager.open(transcriptPath);
    const { seen, stop } = watchSignals();
    try {
      recordCompactionEdge({
        writer: { sessionManager },
        sessionKey: SESSION_KEY,
        runId: "run-1",
        signalRunId: "run-1",
        operationId: "ep-1",
        state: "completed",
      });
    } finally {
      stop();
    }
    expect(seen[0].rowsAtEmit.map((row) => row.state)).toEqual(["completed"]);
    expect(sessionManager.getEntries().some((entry) => entry.type === "message")).toBe(true);
  });
});

describe("the request decision", () => {
  it("starts a new episode when nothing is compacting", () => {
    const decision = decideCompactionRequest({ inFlight: false, mintEpisodeId: () => "ep-1" });
    expect(decision).toEqual({ action: "start", episodeId: "ep-1" });
  });

  it("absorbs a second request into the episode already running", () => {
    // Not "rejects": the person asked for a compaction and a compaction is
    // happening, so they are told which one they joined. Stacking a second
    // compactor call on the same transcript is what this prevents.
    const decision = decideCompactionRequest({
      inFlight: true,
      inFlightEpisodeId: "ep-1",
      mintEpisodeId: () => {
        throw new Error("must not mint a rival episode");
      },
    });
    expect(decision).toEqual({ action: "absorb", episodeId: "ep-1" });
  });

  it("mints ids that do not collide", () => {
    const ids = new Set(Array.from({ length: 64 }, () => mintCompactionEpisodeId()));
    expect(ids.size).toBe(64);
  });
});

describe("latching a request", () => {
  it("latches the session at REQUEST time, not when the compactor starts", () => {
    // The window between "somebody asked" and "the compactor got round to it"
    // is exactly where a second request would otherwise slip through.
    expect(isSessionCompacting(SESSION_KEY)).toBe(false);
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY });
    expect(isSessionCompacting(SESSION_KEY)).toBe(true);
    releaseCompactionRequest(SESSION_KEY, record.episodeId);
    expect(isSessionCompacting(SESSION_KEY)).toBe(false);
  });

  it("writes nothing, so a compaction call finds the transcript as the last turn left it", () => {
    // A compaction status entry is kept to the newest one in model history, so
    // a `requested` entry written before the call would drop an earlier one
    // from the request and the provider's cache would not match
    // (compaction-request.ts). The executor writes it with `running`.
    const first = latchCompactionRequest({ sessionKey: SESSION_KEY });
    expect(first.started).toBe(true);
    expect(readStatusRows(transcriptPath)).toHaveLength(0);

    // Control: the same fixture is writable, so "nothing was written" is about
    // the latch and not about the transcript being unwritable.
    appendCompactionStatusToTranscript({ transcriptPath, operationId: "control", state: "running" });
    expect(readStatusRows(transcriptPath)).toHaveLength(1);
  });

  it("a second request joins the episode in flight and reports it", () => {
    const first = latchCompactionRequest({ sessionKey: SESSION_KEY });
    const second = latchCompactionRequest({ sessionKey: SESSION_KEY });

    expect(second).toEqual({ episodeId: first.episodeId, started: false });
  });

  it("keeps the whole episode on one join key, in order", () => {
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY });
    for (const state of ["requested", "running", "completed"] as const) {
      appendCompactionStatusToTranscript({ transcriptPath, operationId: record.episodeId, state });
    }

    const rows = readStatusRows(transcriptPath);
    expect(rows.map((row) => row.state)).toEqual(["requested", "running", "completed"]);
    expect(new Set(rows.map((row) => row.operationId))).toEqual(new Set([record.episodeId]));
  });

  it("does not write the same edge twice for one episode", () => {
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY });
    // The idempotency key is the second line of defence behind the latch: a
    // repeated edge for the same episode is deduplicated by the writer itself.
    for (let index = 0; index < 2; index += 1) {
      appendCompactionStatusToTranscript({
        transcriptPath,
        operationId: record.episodeId,
        state: "requested",
        request: { requestSource: "user", requestedAt: new Date().toISOString() },
      });
    }
    expect(readStatusRows(transcriptPath)).toHaveLength(1);
  });
});

describe("the open/closed phase", () => {
  it("treats a request with no outcome as a compaction in progress", () => {
    // This is what lets a client that loaded mid-compaction render the right
    // phase from persisted entries alone, with no live event to adopt.
    expect(isOpenCompactionStatusState("requested")).toBe(true);
    expect(isOpenCompactionStatusState("running")).toBe(true);
  });

  it("treats every terminal edge as closed", () => {
    for (const state of COMPACTION_STATUS_STATE_VALUES) {
      if (state === "requested" || state === "running") {
        continue;
      }
      expect(isOpenCompactionStatusState(state)).toBe(false);
    }
  });
});

describe("a compaction's live frame names its chat", () => {
  it("carries the chat's key on a run no context names, as a run that only compacts is", () => {
    const keys: Array<string | undefined> = [];
    const stop = onAgentEvent((event: AgentEventPayload) => {
      if (event.stream === "compaction") {
        keys.push(event.sessionKey);
      }
    });
    try {
      for (const state of ["running", "completed"] as const) {
        recordCompactionEdge({
          sessionKey: SESSION_KEY,
          signalRunId: "compact-cmp-keyed",
          operationId: "cmp-keyed",
          state,
        });
      }
    } finally {
      stop();
    }
    // A chat's tab drops a frame whose key is not its own (ui useChatSync).
    expect(keys).toEqual([SESSION_KEY, SESSION_KEY]);
  });

  /** The episode ids the live frames named, in order. */
  function framedEpisodes(record: () => void): Array<{ phase: unknown; episodeId: unknown }> {
    const seen: Array<{ phase: unknown; episodeId: unknown }> = [];
    const stop = onAgentEvent((event: AgentEventPayload) => {
      if (event.stream === "compaction") {
        const data = event.data as { phase?: unknown; episodeId?: unknown };
        seen.push({ phase: data.phase, episodeId: data.episodeId });
      }
    });
    try {
      record();
    } finally {
      stop();
    }
    return seen;
  }

  it("names the episode on its start and its end, so a tab that hears the frame first names the start's card", () => {
    const seen = framedEpisodes(() => {
      for (const state of ["running", "completed"] as const) {
        recordCompactionEdge({ sessionKey: SESSION_KEY, signalRunId: "run-1", operationId: "cmp-framed", state });
      }
    });

    expect(seen).toEqual([
      { phase: "start", episodeId: "cmp-framed" },
      { phase: "end", episodeId: "cmp-framed" },
    ]);
  });

  it("names a request's episode as its start did, whatever id an edge under it carries", () => {
    let episodeId = "";
    const seen = framedEpisodes(() => {
      const record = latchCompactionRequest({ sessionKey: SESSION_KEY, origin: { requestSource: "user" } });
      episodeId = record.episodeId;
      try {
        for (const state of ["running", "completed"] as const) {
          recordCompactionEdge({ sessionKey: SESSION_KEY, signalRunId: "run-2", operationId: "run-2:own", state });
        }
      } finally {
        releaseCompactionRequest(SESSION_KEY, record.episodeId, { completed: true });
      }
    });

    expect(episodeId).not.toBe("");
    expect(seen).toEqual([
      { phase: "start", episodeId },
      { phase: "end", episodeId },
    ]);
  });
});

describe("boot reconciliation", () => {
  it("closes an episode the restart interrupted", () => {
    // A compaction cannot outlive the process running it. Left open, the entry
    // reports a compaction that died as though it were still going -- to this
    // client and to every other one, forever.
    const repairs = reconcileInterruptedCompactions([
      { episodeId: "ep-1", state: "requested" },
      { episodeId: "ep-1", state: "running" },
    ]);
    expect(repairs).toEqual([{ episodeId: "ep-1", state: "failed", reason: COMPACTION_INTERRUPTED_BY_RESTART }]);
  });

  it("leaves an episode that finished alone", () => {
    for (const terminal of ["completed", "failed", "cancelled", "skipped"] as const) {
      const repairs = reconcileInterruptedCompactions([
        { episodeId: "ep-1", state: "running" },
        { episodeId: "ep-1", state: terminal },
      ]);
      expect(repairs).toEqual([]);
    }
  });

  it("reads the LATEST edge per episode, not the first", () => {
    const repairs = reconcileInterruptedCompactions([
      { episodeId: "done", state: "requested" },
      { episodeId: "open", state: "requested" },
      { episodeId: "done", state: "completed" },
      { episodeId: "open", state: "running" },
    ]);
    expect(repairs.map((repair) => repair.episodeId)).toEqual(["open"]);
  });

  it("writes the repair as a real terminal entry", () => {
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY });
    appendCompactionStatusToTranscript({ transcriptPath, operationId: record.episodeId, state: "requested" });
    const rows = readStatusRows(transcriptPath);
    const repairs = reconcileInterruptedCompactions(
      rows.map((row) => ({ episodeId: row.operationId, state: row.state as "requested" })),
    );
    expect(applyCompactionReconciliation({ transcriptPath, sessionKey: SESSION_KEY, repairs })).toBe(1);

    const after = readStatusRows(transcriptPath);
    expect(after.map((row) => row.state)).toEqual(["requested", "failed"]);
    expect(after[1].operationId).toBe(record.episodeId);
    expect(after[1].reason).toBe(COMPACTION_INTERRUPTED_BY_RESTART);
    // And the repaired episode is closed, so nothing renders it as in progress.
    expect(
      reconcileInterruptedCompactions(
        after.map((row) => ({ episodeId: row.operationId, state: row.state as "failed" })),
      ),
    ).toEqual([]);
  });
});

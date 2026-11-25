/**
 * A runtime notice after a restart takes the more outside of the session's own origin and its latest turn's, read
 * from the row's start with the turn-id check (T-inside-rule, item 14). No origin when the latest turn had none, or
 * when the row cannot show it. Read by the REAL readers over a stated store and transcript.
 *
 * The four notices that resume a session's work after a restart, each by the reader it calls:
 * - orphan recovery and a job's resume (`agents/subagent-orphan-recovery.ts`, `jobs/orchestrator/resume.ts`):
 *   `reportOriginFor`; the orphan recovery's own call is also pinned end to end in
 *   `harness-permissions/pr208-proof-handons.test.ts`;
 * - the task-resume nudge and a cancel (`jobs/orchestrator/task-resume-nudge.ts`, `jobs/lifecycle/cancel.ts`):
 *   `noticeOriginFor`.
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  transcripts: new Map<string, string>(),
}));

vi.mock("../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));

vi.mock("../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));

vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

const { noticeOriginFor, reportOriginFor, resetRunTurnOriginsForTest } = await import("./turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("./pi-embedded-runner/run/session-last-turn.js");

const HELPER = "agent:arc-ui:subagent:a2a-bram";

/** The row's start of its latest turn, and the transcript's latest user message, with ids that match or not. */
function helperRow(params: { origin?: string; matches?: boolean; rowOrigin?: string }): void {
  const sessionId = "s-bram";
  store.rows.set(HELPER, {
    sessionId,
    spawnedBy: "agent:arc-orch:subagent:a2a-lyra",
    ...(params.rowOrigin === undefined ? { messageOrigin: "operator" } : { messageOrigin: params.rowOrigin }),
    lastTurnStart: { sessionId, turnStartId: "t-latest", ...(params.origin ? { origin: params.origin } : {}) },
  });
  store.transcripts.set(
    sessionId,
    JSON.stringify({
      type: "message",
      id: "m1",
      message: {
        role: "user",
        content: [{ type: "text", text: "work" }],
        playerOneTurnStart: params.matches === false ? "t-other" : "t-latest",
      },
    }),
  );
}

beforeEach(() => {
  store.rows.clear();
  store.transcripts.clear();
  // A restart: this process holds no run and no last turn.
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

const readers: Array<[string, (sessionKey: string) => string | undefined]> = [
  ["orphan recovery", (key) => reportOriginFor({ sessionKey: key })],
  ["a job's resume", (key) => reportOriginFor({ sessionKey: key })],
  ["the task-resume nudge", noticeOriginFor],
  ["a cancel", noticeOriginFor],
];

describe("a notice after a restart, to an operator-made helper", () => {
  for (const [notice, read] of readers) {
    it(`${notice}: a latest turn a contact's chain started stays the contact's`, () => {
      helperRow({ origin: "contact" });
      expect(read(HELPER)).toBe("contact");
    });

    it(`${notice}: a latest turn with no origin gives none`, () => {
      helperRow({});
      expect(read(HELPER)).toBeUndefined();
    });

    it(`${notice}: a start the transcript's latest turn does not match gives none`, () => {
      helperRow({ origin: "operator", matches: false });
      expect(read(HELPER)).toBeUndefined();
    });

    it(`${notice}: control: an inside latest turn stays inside`, () => {
      helperRow({ origin: "operator" });
      expect(read(HELPER)).toBe("operator");
    });
  }

  it("the row's own outside origin beats an inside latest turn", () => {
    helperRow({ origin: "operator", rowOrigin: "remote" });
    expect(noticeOriginFor(HELPER)).toBe("remote");
  });

  it("a row with no turn recorded yet keeps the session's own origin", () => {
    store.rows.set(HELPER, { sessionId: "s-new", spawnedBy: "agent:main:main", messageOrigin: "operator" });
    expect(noticeOriginFor(HELPER)).toBe("operator");
  });
});

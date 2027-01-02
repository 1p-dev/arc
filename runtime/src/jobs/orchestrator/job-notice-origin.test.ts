/**
 * A job's notice to the chat it reports to is the job's, never the chat's door (the #208 second look, item 2; Bram's
 * merge condition). The attention bubble (`attention.ts`), the bubble for a coordinator that never started
 * (`health-check.ts`) and a coordinator's question (`agents/tools/jobs/job-operator-input.ts`) each start a run in the
 * operator's main chat. With no provenance that run took the chat's owner stamp and was the operator's, so a job an
 * outside turn created started an inside turn holding harness and PC tools. Each now carries `jobNoticeProvenance`:
 * the more outside of the job's recorded origin and the chat's own record, none when either shows none.
 *
 * Read by the REAL readers: the job's origin from the orchestration store, the chat's from its row and transcript,
 * and the turn the run starts by `readTurnOrigin`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";

const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  transcripts: new Map<string, string>(),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.rows.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));
vi.mock("../../sessions/transcript-tail-text.js", () => ({
  readTranscriptTailText: (transcriptPath: string) => store.transcripts.get(path.basename(transcriptPath, ".jsonl")),
}));
// The zombie reaper's gate: the coordinator's session never produced a transcript.
vi.mock("../model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model/coordination-context.js")>()),
  sessionRunEnd: () => null,
  transcriptAgeMs: () => null,
}));
vi.mock("../../gateway/active-runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/active-runs.js")>()),
  readSessionRunRecord: () => null,
}));
vi.mock("../../sessions/operator-engagement.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/operator-engagement.js")>()),
  isOperatorEngaged: () => false,
  wasSessionInterruptedByOperator: () => false,
}));

const { createTaggedLogger } = await import("../../logging/tagged-log.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../../player-one-db/orchestration-store.js");
const { readTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { resetSessionLastTurnsForTests } = await import("../../agents/pi-embedded-runner/run/session-last-turn.js");
const { turnIsInside } = await import("../../sessions/message-origin.js");
const { createJobRequestInputTool } = await import("../../agents/tools/jobs/job-operator-input.js");
const { getJob, saveJob } = await import("../store/jobs.js");
const { saveRuns } = await import("../store/runs.js");
const { saveTasks } = await import("../store/tasks.js");
const { mkJob } = await import("../store/store-test-support.js");
const { bubbleAttentionToCaller } = await import("./attention.js");
const { checkJob } = await import("./health-check.js");

/** The operator's main chat, whose latest turn was the operator's own. */
const MAIN = "agent:main:main";
const JOB_ID = "job-notice";
const RUN_ID = "run-1";

type RunParams = { sessionKey: string; message: string; inputProvenance?: InputProvenance };

function mainChatLastTurn(origin: MessageOrigin): void {
  const sessionId = "s-main";
  store.rows.set(MAIN, { sessionId, lastTurnStart: { sessionId, turnStartId: "t-latest", origin } });
  store.transcripts.set(
    sessionId,
    JSON.stringify({
      type: "message",
      id: "m1",
      message: { role: "user", content: [{ type: "text", text: "hi" }], playerOneTurnStart: "t-latest" },
    }),
  );
}

async function saveJobMadeBy(
  origin: MessageOrigin | undefined,
  opts?: { ownerAuthorityWithheld?: true },
): Promise<void> {
  const job = mkJob(JOB_ID, {
    createdBySession: MAIN,
    operatorSession: MAIN,
    ...(origin ? { origin } : {}),
    ...(opts?.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
    runs: [RUN_ID],
  });
  await saveJob(job);
}

const log = createTaggedLogger({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never, "orch");

/** The three notices, each driven through its own site, returning the run it asked for in the main chat. */
const sites: Array<[string, () => Promise<RunParams>]> = [
  [
    "the attention bubble",
    async () => {
      const run = vi.fn(async (_params: RunParams) => ({ runId: "bubble" }));
      await bubbleAttentionToCaller(
        (await getJob(JOB_ID))!,
        run,
        {
          headline: "The coordinator could not be resumed.",
          reason: "Resume budget exhausted.",
          recommendedActions: [],
        },
        log,
      );
      expect(run).toHaveBeenCalledTimes(1);
      return run.mock.calls[0][0];
    },
  ],
  [
    "the bubble for a coordinator that never started",
    async () => {
      await saveRuns(JOB_ID, [
        {
          id: RUN_ID,
          jobId: JOB_ID,
          instruction: "Plan the work",
          createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
          status: "active",
          tasks: [],
          dependsOn: [],
          order: 0,
          coordinatorSessionKey: `agent:coordinator:subagent:${JOB_ID}-${RUN_ID}`,
        },
      ]);
      await saveTasks(JOB_ID, []);
      const run = vi.fn(async (_params: RunParams) => ({ runId: "bubble" }));
      await checkJob((await getJob(JOB_ID))!, log, run);
      expect(run).toHaveBeenCalledTimes(1);
      return run.mock.calls[0][0];
    },
  ],
  [
    "a coordinator's question",
    async () => {
      const run = vi.fn(async (_params: RunParams & { deliver: boolean }) => ({ runId: "question" }));
      const tool = createJobRequestInputTool(run, {
        agentId: "coord",
        sessionKey: `agent:coord:subagent:job-${JOB_ID}`,
      });
      await tool.execute("call-1", { jobId: JOB_ID, summary: "Which set?", questions: ["A or B?"] });
      expect(run).toHaveBeenCalledTimes(1);
      return run.mock.calls[0][0];
    },
  ],
];

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-notice-origin-"));
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  store.rows.clear();
  store.transcripts.clear();
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  resetRunTurnOriginsForTest();
  resetSessionLastTurnsForTests();
});

describe("a job's notice in the operator's main chat", () => {
  for (const [site, deliver] of sites) {
    for (const outside of ["contact", "hook"] as const) {
      it(`${site}: a job a ${outside} turn created starts no inside turn`, async () => {
        mainChatLastTurn("operator");
        await saveJobMadeBy(outside);

        const params = await deliver();

        expect(params.sessionKey).toBe(MAIN);
        expect(params.inputProvenance).toMatchObject({ kind: "internal_system", sourceTool: "job-notice" });
        expect(params.inputProvenance?.origin).toBe(outside);
        const turn = readTurnOrigin({ sessionKey: MAIN, inputProvenance: params.inputProvenance });
        expect(turn.origin).not.toBe("operator");
        expect(turnIsInside(turn)).toBe(false);
      });
    }

    it(`${site}: a job that records no origin is outside, never the chat's operator turn`, async () => {
      mainChatLastTurn("operator");
      await saveJobMadeBy(undefined);

      const params = await deliver();

      expect(params.inputProvenance?.kind).toBe("internal_system");
      expect(params.inputProvenance?.origin).toBeUndefined();
      // It continues no turn of the chat: the chat's latest operator turn is not its.
      expect(turnIsInside(readTurnOrigin({ sessionKey: MAIN, inputProvenance: params.inputProvenance }))).toBe(false);
    });

    it(`${site}: an operator's job in a chat whose latest turn was a contact's is outside`, async () => {
      mainChatLastTurn("contact");
      await saveJobMadeBy("operator");

      const params = await deliver();

      expect(params.inputProvenance?.origin).toBe("contact");
      expect(turnIsInside(readTurnOrigin({ sessionKey: MAIN, inputProvenance: params.inputProvenance }))).toBe(false);
    });

    it(`${site}: control: an operator's job in the operator's chat is the operator's`, async () => {
      mainChatLastTurn("operator");
      await saveJobMadeBy("operator");

      const params = await deliver();

      expect(params.inputProvenance?.origin).toBe("operator");
      expect(params.inputProvenance?.ownerAuthorityWithheld).toBeUndefined();
      const turn = readTurnOrigin({ sessionKey: MAIN, inputProvenance: params.inputProvenance });
      expect(turn.origin).toBe("operator");
      expect(turn.ownerAuthorityWithheld).toBeUndefined();
      expect(turnIsInside(turn)).toBe(true);
    });

    it(`${site}: an operator job created with ownerAuthorityWithheld preserves withholding on the notice`, async () => {
      mainChatLastTurn("operator");
      await saveJobMadeBy("operator", { ownerAuthorityWithheld: true });

      const params = await deliver();

      expect(params.inputProvenance).toMatchObject({
        kind: "internal_system",
        sourceTool: "job-notice",
        origin: "operator",
        ownerAuthorityWithheld: true,
      });
      const turn = readTurnOrigin({ sessionKey: MAIN, inputProvenance: params.inputProvenance });
      expect(turn.origin).toBe("operator");
      expect(turn.ownerAuthorityWithheld).toBe(true);
    });
  }
});

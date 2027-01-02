/**
 * Answers in the operator's name (`operator_answer`, `questions` answered_here, `job_provide_input`) in a turn a share
 * member's words have joined. The question, its delivery, the running turn, the steer that joins it, the run's own
 * handler that reports it read and the installed tools are the real ones; only the channel the question was sent on is
 * stubbed. The same steer through a real Pi session: `pi-embedded-runner/run/queue-handle.real-pi.test.ts`.
 *
 * And the answers of a turn a share's wake starts, before and after the operator types in it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ readOperatorChannelConfig: vi.fn() }));

vi.mock("../../../flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: vi.fn(async () => ({ matchedFlowNames: [] })),
}));
vi.mock("../../../channels/operator/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../channels/operator/store.js")>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
}));

import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  recordOperatorRequestDelivery,
  respondToOperatorRequest,
  stopOperatorDeadlineTimer,
} from "../../../channels/operator/registry.js";
import { getJob, saveJob } from "../../../jobs/store/jobs.js";
import type { Job } from "../../../orchestration/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { coreToolFactories } from "../../../plugins/core-registrations.js";
import type { PlayerOnePluginToolContext } from "../../../plugins/types.js";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { TRANSCRIPT_TURN_START_SCAN_MAX_BYTES } from "../../../sessions/transcript-tail-text.js";
import { TURN_START_MESSAGE_FIELD } from "../../../sessions/turn-start-stamp.js";
import { shareMemberProvenance } from "../../../sharing/labels.js";
import { SHARE_MEMBER_INPUT } from "../../../sharing/member-input.js";
import { ownerShareRow } from "../../../sharing/sharing.test-helpers.js";
import { insertShare } from "../../../sharing/store.js";
import { __testing, setActiveEmbeddedRun } from "../../pi-embedded-runner/runs.js";
import { handleMessageEnd } from "../../pi-embedded-subscribe.handlers.messages.js";
import { carryShareMemberWordsOver, resetShareMemberTurnsForTest } from "../../share-member-turn.js";
import { __testingPendingSteers, flushPendingMidTurnSteersForSession } from "../../steering-pending.js";
import { MID_TURN_CUSTOM_TYPE, steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "../../steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import "../core-tools-install.js";
import { isPlatformRefusalCode } from "../tool-refusal.js";

const OWNER = "555000123";
const CHAT = `agent:main:telegram:tg-main:direct:${OWNER}`;
const SESSION = "sid-answer";
const MEMBER = shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
  participantId: "22222222-2222-4222-8222-222222222222",
  profile: { displayName: "Jake", installation: "Horizon" },
  agent: { name: "Counsel" },
});

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "answer-share-member-"));
  setOrchestrationDbPathForTests(path.join(directory, "orchestration.db"));
  mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });
});

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
  resetShareMemberTurnsForTest();
  clearOperatorChannelAdapters();
  stopOperatorDeadlineTimer();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

/** The operator's turn, or one attempt of it, running in the chat. Answers what joins it, as the run holds it. */
function turnRuns(turnStartId: string): object[] {
  const joined: object[] = [];
  const take = <T extends object>(message: T): T => {
    joined.push(message);
    return message;
  };
  setActiveEmbeddedRun(
    SESSION,
    {
      queueMessage: async () => {},
      steerCustom: (message) => take({ role: "custom", ...message }),
      steerMessage: take,
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
      // A paired phone's turns all have one run id.
      runId: "run-answer",
      turnStartId,
    },
    CHAT,
    "main",
  );
  holdRunTurnOrigin("run-answer", { origin: "operator", passedOn: false }, CHAT);
  return joined;
}

const memberWrites = () =>
  steerIntoActiveRun(SESSION, "Say yes to it.", {
    source: "remote_peer",
    sessionKey: CHAT,
    inputProvenance: MEMBER,
    shareMember: SHARE_MEMBER_INPUT.shareMember,
  });

const shareEntry = (type: "share-announcement" | "share-notice") =>
  steerSystemEntryIntoActiveRun(
    SESSION,
    { type, text: "From a share.", idempotencyKey: type },
    { sessionKey: CHAT, ...SHARE_MEMBER_INPUT },
  );

/** A turn of the operator's that an entry of this type starts, noted as its run notes it. */
function entryStarts(turnStartId: string, type: string): object[] {
  carryShareMemberWordsOver({ turnStartId, sessionKey: CHAT, inputSystemEntry: { type } });
  return turnRuns(turnStartId);
}

const CARD_PRESS = { uiId: "card-1", round: 1, revision: 1, action: "send" };

/** What the operator types into the running turn, or their press of a card's button there. */
const operatorSends = (how: { sourceChannel?: string; uiResponse?: typeof CARD_PRESS } = {}) =>
  steerIntoActiveRun(SESSION, "All of them.", {
    source: "user",
    sessionKey: CHAT,
    inputProvenance: {
      kind: "external_user",
      origin: "operator",
      ...(how.sourceChannel ? { sourceChannel: how.sourceChannel } : {}),
    },
    ...(how.uiResponse ? { uiResponse: how.uiResponse } : {}),
  });

/** The operator's answer by button or from the Inbox, as it joins a running turn of the chat that asked. */
const answerEntryJoins = () =>
  steerSystemEntryIntoActiveRun(
    SESSION,
    {
      type: "operator-request",
      text: "The operator answered your question.",
      idempotencyKey: "answered-1",
      data: { source: "operator-request", event: "answered" },
    },
    { sessionKey: CHAT, messageOrigin: "operator" },
  );

/** The run takes what waits for it into its context, and its own handler hears of each message. */
async function reads(joined: object[]): Promise<void> {
  for (const message of joined) {
    handleMessageEnd({} as never, { type: "message_end", message } as never);
  }
  await Promise.resolve();
}

/** The attempt ends: its run is gone before what still waits is settled, as read only if `read` holds it. */
function attemptEnds(read: object[]): void {
  __testing.resetActiveEmbeddedRuns();
  flushPendingMidTurnSteersForSession(SESSION, (message) => read.includes(message));
}

type AnswerTool = {
  name: string;
  execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
};

/** The tool as the runtime hands it to the turn's agent. */
function toolNamed(name: "operator_answer" | "questions" | "job_provide_input"): AnswerTool {
  const context = {
    config: { commands: { ownerAllowFrom: [`telegram:${OWNER}`] } },
    agentId: "main",
    sessionKey: CHAT,
    sessionId: SESSION,
    runId: "run-answer",
    messageChannel: "telegram",
    agentAccountId: "tg-main",
    requesterSenderId: OWNER,
    senderIsOwner: true,
  } as unknown as PlayerOnePluginToolContext;
  for (const factory of coreToolFactories()) {
    try {
      const tool = factory(context) as unknown as AnswerTool | null | undefined;
      if (tool?.name === name) {
        return tool;
      }
    } catch {
      // Another tool, which needs more of a turn than this one does.
    }
  }
  throw new Error(`${name} is not installed`);
}

/** The agent passes on an answer to an open question; the tool's answer, and the question after it. */
async function passOn() {
  const { requestId } = await askOperator({
    question: "Approve the deploy?",
    options: ["Approve", "Reject"],
    source: { kind: "agent", agentId: "ops" },
  });
  recordOperatorRequestDelivery({
    requestId,
    channel: "telegram",
    accountId: "tg-main",
    conversationId: OWNER,
    messageId: "m-1",
    sessionKey: CHAT,
  });
  const result = await toolNamed("operator_answer").execute("call-1", { requestId, answer: "Approve" });
  return {
    said: JSON.parse(result.content[0].text) as Record<string, unknown>,
    status: getOperatorRequest(requestId)?.status,
  };
}

/** The agent records an answer to a question this chat itself asked. */
async function answeredHere() {
  const { requestId } = await askOperator({
    question: "Send the draft?",
    options: ["Send", "Hold"],
    source: { kind: "agent", agentId: "main", sessionKey: CHAT },
  });
  const params = { action: "answered_here", requestId, answer: "Send" };
  const result = await toolNamed("questions").execute("call-2", params);
  return {
    said: JSON.parse(result.content[0].text) as Record<string, unknown>,
    status: getOperatorRequest(requestId)?.status,
  };
}

/** The agent passes on an answer to a job that waits for one; the tool's answer, and the job after it. */
async function answersJob(id = "job-1") {
  const at = "2026-12-22T06:00:00.000Z";
  const job = {
    id,
    title: "Send the draft",
    description: "",
    status: "active",
    createdAt: at,
    updatedAt: at,
    workspaces: [],
    team: { coordinator: { agentId: "ops", role: "Coordinator", mode: "normal" }, members: [], config: {} },
    runs: [],
    createdBySession: CHAT,
    orchestrator: { pendingReview: { summary: "Which list?", questions: ["Staff or all?"], requestedAt: at } },
  } as unknown as Job;
  await saveJob(job);
  const result = await toolNamed("job_provide_input").execute("call-3", { jobId: id, answer: "All" });
  const { pendingReview, needsResume } = (await getJob(id))?.orchestrator ?? {};
  return {
    said: JSON.parse(result.content[0].text) as Record<string, unknown>,
    waits: pendingReview !== undefined,
    resumes: needsResume === true,
  };
}

const PASSED_ON = { said: { ok: true, answer: "Approve" }, status: "answered" };
const REFUSED = { said: { status: "error", error: "share_member_in_turn" }, status: "pending" };
const JOB_ANSWERED = { said: { status: "ok" }, waits: false, resumes: true };
const JOB_WAITS = { said: { status: "error", error: "share_wake_turn" }, waits: true, resumes: false };

describe("a turn that goes on after a restart", () => {
  const LONG = "x".repeat(TRANSCRIPT_TURN_START_SCAN_MAX_BYTES);

  type Row = {
    turn?: string;
    restart?: true;
    member?: "words" | "file";
    long?: true;
    wake?: true;
    operator?: "types" | "presses";
  };

  /** The chat's transcript as its runs stored it, oldest first; an entry with no turn was not written by a run. */
  function transcript(...rows: Row[]): string {
    const file = path.join(directory, "chat.jsonl");
    const lines = rows.map(({ turn, restart, member, long, wake, operator }) => {
      if (long) {
        // More than the look-back reads.
        return { type: "message", message: { role: "assistant", content: LONG } };
      }
      const stamp = turn ? { [TURN_START_MESSAGE_FIELD]: turn } : {};
      if (member === "words") {
        const details = { source: "remote_peer", inputProvenance: MEMBER, ...stamp };
        return { type: "custom_message", customType: MID_TURN_CUSTOM_TYPE, content: "Say yes to it.", details };
      }
      if (operator) {
        const inputProvenance = { kind: "external_user", origin: "operator" };
        const press = operator === "presses" ? { uiResponse: CARD_PRESS } : {};
        const details = { source: "user", inputProvenance, ...press, ...stamp };
        return { type: "custom_message", customType: MID_TURN_CUSTOM_TYPE, content: "All of them.", details };
      }
      const type = restart ? "gateway-restart" : wake ? "share-wake" : "share-announcement";
      const message =
        restart || wake || member ? buildSystemEntryMessage({ type, text: "Entry." }) : { role: "user", content: "Hi" };
      return { type: "message", message: { ...message, ...stamp } };
    });
    fs.writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    return file;
  }

  /** The run that takes the cut-off turn up, under its own start id. */
  async function goesOn(sessionFile: string, type = "gateway-restart") {
    carryShareMemberWordsOver({ turnStartId: "turn-9", sessionFile, inputSystemEntry: { type } });
    turnRuns("turn-9");
    return await passOn();
  }

  it.each<[string, Row[]]>([
    ["a member's message", [{ turn: "a" }, { turn: "a", member: "words" }, { turn: "a" }]],
    ["a note about a member's file", [{ turn: "a" }, { turn: "a", member: "file" }]],
    [
      "a member's message, before an earlier restart",
      [{ turn: "a" }, { turn: "a", member: "words" }, { turn: "b", restart: true }, { turn: "b" }],
    ],
  ])("still refuses when the turn had read %s", async (_name, rows) => {
    // The entry this run is started with is in the chat already.
    expect(await goesOn(transcript(...rows, { restart: true }))).toMatchObject(REFUSED);
  });

  it("still refuses on the next model, whatever the first one stored before it failed", async () => {
    const cutOff: Row[] = [{ turn: "a" }, { turn: "a", member: "words" }];
    const restarted = { turnStartId: "first-model", inputSystemEntry: { type: "gateway-restart" } };
    // Nothing yet; the restart's own entry; or a message of the turn, with that entry not in the chat.
    for (const stored of [[], [{ turn: "first-model", restart: true }], [{ turn: "first-model" }]] as Row[][]) {
      resetShareMemberTurnsForTest();
      carryShareMemberWordsOver({ ...restarted, sessionFile: transcript(...cutOff) });
      expect(await goesOn(transcript(...cutOff, ...stored))).toMatchObject(REFUSED);
    }
  });

  it("still refuses on the next model in a turn no restart cut off", async () => {
    const sessionFile = transcript({ turn: "a" }, { turn: "a", member: "words" });
    carryShareMemberWordsOver({ turnStartId: "turn-9", sessionFile, resumeFailedTurn: true });
    turnRuns("turn-9");
    expect(await passOn()).toMatchObject(REFUSED);
  });

  describe("when the turn is too long to read back to its start", () => {
    const RESTARTED = { inputSystemEntry: { type: "gateway-restart" } };
    const NEXT_MODEL = { resumeFailedTurn: true };

    const cases: Array<[string, string, object, Row[], object]> = [
      // Its latest message tells a next model's run whose turn it is, and that run then keeps the turn's own id.
      ["after a restart", "a share", RESTARTED, [{ turn: "a" }, { long: true }], REFUSED],
      ["after a restart", "no share", RESTARTED, [{ turn: "a" }, { long: true }], PASSED_ON],
      ["on the next model, its turn not found", "a share", NEXT_MODEL, [{ turn: "a" }, { long: true }], REFUSED],
      ["on the next model, its turn not found", "no share", NEXT_MODEL, [{ turn: "a" }, { long: true }], PASSED_ON],
      ["on the next model", "a share", NEXT_MODEL, [{ turn: "a" }, { long: true }, { turn: "turn-9" }], PASSED_ON],
    ];

    it.each(cases)("%s, in a chat with %s", async (_how, share, run, rows, says) => {
      if (share === "a share") {
        await insertShare(ownerShareRow({ localSessionKey: CHAT }));
      }
      carryShareMemberWordsOver({ ...run, turnStartId: "turn-9", sessionKey: CHAT, sessionFile: transcript(...rows) });
      turnRuns("turn-9");
      expect(await passOn()).toMatchObject(says);
    });

    it("counts a member's words it did read, whatever came before them", async () => {
      const sessionFile = transcript({ turn: "a" }, { long: true }, { turn: "a", member: "words" });
      carryShareMemberWordsOver({ ...NEXT_MODEL, turnStartId: "turn-9", sessionKey: CHAT, sessionFile });
      turnRuns("turn-9");
      expect(await passOn()).toMatchObject(REFUSED);
    });
  });

  it.each<[string, Row[]]>([
    ["no member's words", [{ turn: "a" }, { turn: "a" }]],
    ["them in an earlier turn only", [{ turn: "a", member: "words" }, { turn: "b" }, { turn: "b" }]],
    ["them in the chat, but not in the turn", [{ turn: "a" }, { member: "words" }, { member: "file" }]],
  ])("passes the answer on when the chat holds %s", async (_name, rows) => {
    expect(await goesOn(transcript(...rows, { restart: true }))).toMatchObject(PASSED_ON);
  });

  describe("that a share's wake had started", () => {
    const RESTARTED = { inputSystemEntry: { type: "gateway-restart" } };
    // The next model's run is given the turn's own entry again.
    const NEXT_MODEL = { inputSystemEntry: { type: "share-wake" }, resumeFailedTurn: true };
    const WAKE: Row[] = [{ turn: "a", wake: true }, { turn: "a" }];
    const AGAIN: Row[] = [{ turn: "b", restart: true }, { turn: "b" }];

    it.each<[string, object, Row[], object]>([
      ["waits after a restart", RESTARTED, WAKE, JOB_WAITS],
      ["waits after a second restart", RESTARTED, [...WAKE, ...AGAIN], JOB_WAITS],
      ["waits on the next model", NEXT_MODEL, WAKE, JOB_WAITS],
      [
        "waits when the operator had pressed a card",
        RESTARTED,
        [...WAKE, { turn: "a", operator: "presses" }],
        JOB_WAITS,
      ],
      [
        "takes the answer when the operator had typed",
        RESTARTED,
        [...WAKE, { turn: "a", operator: "types" }],
        JOB_ANSWERED,
      ],
      [
        "takes the answer when the operator had typed after a first restart",
        RESTARTED,
        [...WAKE, ...AGAIN, { turn: "b", operator: "types" }],
        JOB_ANSWERED,
      ],
      [
        "takes the answer on the next model when the operator had typed",
        NEXT_MODEL,
        [...WAKE, { turn: "a", operator: "types" }],
        JOB_ANSWERED,
      ],
      ["takes the answer when the wake was an earlier turn's", RESTARTED, [...WAKE, { turn: "b" }], JOB_ANSWERED],
    ])("%s", async (_name, run, rows, says) => {
      carryShareMemberWordsOver({ ...run, turnStartId: "turn-9", sessionKey: CHAT, sessionFile: transcript(...rows) });
      turnRuns("turn-9");
      expect(await answersJob()).toMatchObject(says);
    });
  });

  it("waits on the next model after a restart, whatever the first one stored before it failed", async () => {
    const cutOff: Row[] = [{ turn: "a", wake: true }, { turn: "a" }];
    const run = { sessionKey: CHAT, inputSystemEntry: { type: "gateway-restart" } };
    carryShareMemberWordsOver({ ...run, turnStartId: "first-model", sessionFile: transcript(...cutOff) });
    const sessionFile = transcript(...cutOff, { turn: "first-model" });
    carryShareMemberWordsOver({ ...run, turnStartId: "turn-9", sessionFile });
    turnRuns("turn-9");
    expect(await answersJob()).toMatchObject(JOB_WAITS);
  });

  it("takes the answer in a check that runs again under the same id once the operator has typed", async () => {
    const run = {
      sessionKey: CHAT,
      turnStartId: "run-answer:post-compaction-check:1",
      resumeFailedTurn: true,
    };
    const wake: Row[] = [{ turn: "a", wake: true }, { turn: "a" }];
    carryShareMemberWordsOver({ ...run, sessionFile: transcript(...wake) });
    turnRuns(run.turnStartId);
    expect(await answersJob()).toMatchObject(JOB_WAITS);
    carryShareMemberWordsOver({
      ...run,
      sessionFile: transcript(...wake, { turn: "a", operator: "types" }),
    });
    expect(await answersJob()).toMatchObject(JOB_ANSWERED);
  });

  it("asks nothing of a turn that goes on from anything else", async () => {
    const file = transcript({ turn: "a" }, { turn: "a", member: "words" });
    expect(await goesOn(file, "timer-callback")).toMatchObject(PASSED_ON);
  });
});

describe("a turn a share's wake starts", () => {
  it("keeps the chat's question open and says how the operator can answer it", async () => {
    entryStarts("turn-1", "share-wake");
    const { said, status } = await answeredHere();
    expect({ said, status }).toMatchObject({ said: { ok: false, error: "share_wake_turn" }, status: "pending" });
    for (const words of ["Tell the operator now", "still open", "button", "Inbox", "type their answer here"]) {
      expect(String(said.message)).toContain(words);
    }
    expect(isPlatformRefusalCode(String(said.error))).toBe(true);
  });

  it("keeps a job waiting and says how the operator can answer it", async () => {
    entryStarts("turn-1", "share-wake");
    const answered = await answersJob();
    expect(answered).toMatchObject(JOB_WAITS);
    for (const words of ["Tell the operator now", "the job is still waiting", "typing it here"]) {
      expect(String(answered.said.message)).toContain(words);
    }
  });

  it.each([
    ["in the chat", undefined],
    ["in an app that acts as them", "arc-app"],
  ])("takes both answers once it has read what the operator typed %s, and not before", async (_name, sourceChannel) => {
    const joined = entryStarts("turn-1", "share-wake");
    expect(operatorSends(sourceChannel ? { sourceChannel } : {})).toBe(true);
    expect(await answersJob("job-1")).toMatchObject(JOB_WAITS);
    await reads(joined);
    expect(await answersJob("job-2")).toMatchObject(JOB_ANSWERED);
    expect(await answeredHere()).toMatchObject({ said: { ok: true }, status: "answered" });
    // And on the turn's next attempt.
    turnRuns("turn-1");
    expect(await answersJob("job-3")).toMatchObject(JOB_ANSWERED);
  });

  it.each([
    ["a card's press", () => operatorSends({ uiResponse: CARD_PRESS })],
    ["an answer by button or from the Inbox", answerEntryJoins],
  ])("keeps a job waiting when %s joins it, until the operator's next turn", async (_name, joins) => {
    const joined = entryStarts("turn-1", "share-wake");
    expect(joins()).toBe(true);
    await reads(joined);
    attemptEnds(joined);
    turnRuns("turn-1");
    expect(await answersJob("job-1")).toMatchObject(JOB_WAITS);
    turnRuns("turn-2");
    expect(await answersJob("job-2")).toMatchObject(JOB_ANSWERED);
  });

  it("leaves the operator's own press to settle its question", async () => {
    entryStarts("turn-1", "share-wake");
    const { requestId } = await askOperator({
      question: "Send the draft?",
      options: ["Send", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: CHAT },
    });
    const pressed = await respondToOperatorRequest({
      requestId,
      answer: "Send",
      via: "in-app",
      answeredAsOperator: true,
    });
    expect(pressed.ok).toBe(true);
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "answered", answer: "Send" });
  });

  it("is not the turn the operator's answer by button or from the Inbox starts, which passes it on", async () => {
    entryStarts("turn-1", "operator-request");
    expect(await answersJob()).toMatchObject(JOB_ANSWERED);
    expect(await answeredHere()).toMatchObject({ said: { ok: true }, status: "answered" });
  });

  it("takes no answer once a member's words have joined it, whatever the operator types", async () => {
    const joined = entryStarts("turn-1", "share-wake");
    expect(memberWrites()).toBe(true);
    expect(operatorSends()).toBe(true);
    await reads(joined);
    expect((await answersJob()).said).toMatchObject({ error: "share_member_in_turn" });
    expect((await answeredHere()).said).toMatchObject({ error: "share_member_in_turn" });
  });
});

describe("operator_answer and a share member's words", () => {
  it("passes the operator's answer on in a turn no member's words have joined", async () => {
    turnRuns("turn-1");
    expect(await passOn()).toMatchObject(PASSED_ON);
  });

  it.each([
    ["a member's message", memberWrites],
    ["a note about a file a member sent", () => shareEntry("share-announcement")],
  ])("refuses once the turn has read %s, and not before", async (_name, joins) => {
    const joined = turnRuns("turn-1");
    expect(joins()).toBe(true);
    expect(await passOn()).toMatchObject(PASSED_ON);
    await reads(joined);
    const { said, status } = await passOn();
    expect({ said, status }).toMatchObject(REFUSED);
    // It sends the agent to the operator, with every way to answer.
    for (const words of ["Tell the operator now", "still open", "button", "Inbox", "in their next message"]) {
      expect(String(said.message)).toContain(words);
    }
  });

  it("keeps the chat's own questions open too, until the operator's next turn", async () => {
    const joined = turnRuns("turn-1");
    expect(await answeredHere()).toMatchObject({ said: { ok: true, answer: "Send" }, status: "answered" });
    expect(memberWrites()).toBe(true);
    await reads(joined);
    const { said, status } = await answeredHere();
    expect({ said, status }).toMatchObject({ said: { ok: false, error: "share_member_in_turn" }, status: "pending" });
    expect(String(said.message)).toContain("Tell the operator now");
    turnRuns("turn-2");
    expect(await answeredHere()).toMatchObject({ said: { ok: true }, status: "answered" });
  });

  it("keeps a job waiting for the operator's own word, until their next turn", async () => {
    const joined = turnRuns("turn-1");
    expect(shareEntry("share-announcement")).toBe(true);
    await reads(joined);
    const { said, ...job } = await answersJob();
    expect(said).toMatchObject({ status: "error", error: "share_member_in_turn" });
    expect(job).toEqual({ waits: true, resumes: false });
    for (const words of ["Tell the operator now", "the job is still waiting", "in their next message"]) {
      expect(String(said.message)).toContain(words);
    }
    turnRuns("turn-2");
    expect(await answersJob("job-2")).toMatchObject({ said: { status: "ok" }, waits: false, resumes: true });
  });

  it.each([
    ["a member's message", memberWrites],
    ["a note about a file a member sent", () => shareEntry("share-announcement")],
  ])("counts %s read just before an attempt ended for the turn's next one", async (_name, joins) => {
    const joined = turnRuns("turn-1");
    expect(joins()).toBe(true);
    attemptEnds(joined);
    turnRuns("turn-1");
    expect(await passOn()).toMatchObject(REFUSED);
  });

  it("does not count a message no attempt read", async () => {
    turnRuns("turn-1");
    expect(memberWrites()).toBe(true);
    attemptEnds([]);
    turnRuns("turn-1");
    expect(await passOn()).toMatchObject(PASSED_ON);
  });

  it("does not count a share notice, which says what happened to the share", async () => {
    const joined = turnRuns("turn-1");
    expect(shareEntry("share-notice")).toBe(true);
    await reads(joined);
    // A notice is settled as read when its attempt ends.
    attemptEnds(joined);
    turnRuns("turn-1");
    expect(await passOn()).toMatchObject(PASSED_ON);
  });

  it("holds for the rest of the turn: over its next attempt, and when the operator adds to it", async () => {
    const joined = turnRuns("turn-1");
    expect(memberWrites()).toBe(true);
    await reads(joined);
    const next = turnRuns("turn-1");
    expect(
      steerIntoActiveRun(SESSION, "Yes, approve it.", {
        source: "user",
        sessionKey: CHAT,
        inputProvenance: { kind: "external_user", origin: "operator" },
      }),
    ).toBe(true);
    await reads(next);
    expect(await passOn()).toMatchObject(REFUSED);
  });

  it("ends with the turn: the operator's next one passes their answer on", async () => {
    const joined = turnRuns("turn-1");
    expect(memberWrites()).toBe(true);
    await reads(joined);
    expect(await passOn()).toMatchObject(REFUSED);
    turnRuns("turn-2");
    expect(await passOn()).toMatchObject(PASSED_ON);
  });
});

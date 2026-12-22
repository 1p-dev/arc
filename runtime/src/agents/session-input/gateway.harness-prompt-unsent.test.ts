import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { markGatewayDraining, resetAllLanes } from "../../process/command-queue.js";
import { captureEnv } from "../../test-utils/env.js";
import { createHarnessPromptMark } from "./drain-hold.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { createSessionInputQueueStore, isHarnessPromptPending } from "./store.js";

/**
 * A teammate's message to a coding harness that waits for a machine seat, cut by a gateway restart (mai, 21 Dec 2026
 * 12:06-12:14): the harness turn wrote the message's user row as it took the session, the seat came eight minutes
 * later, the restart cut the turn before the prompt went, and the next process read the row as delivery and settled
 * the message unread. Here the harness turn is played as `commands/agent.ts` plays it: the queue row's not-yet-sent
 * mark (`createHarnessPromptMark`), the user row keyed by the run id and the message's client id, and the prompt.
 */

const LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
const HARNESS = "agent:agy-pc-d2:acp:912dc187-32fc-4efa-aea7-f88826f36fca";
const EMBEDDED = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";

const SENT = Date.parse("2026-12-21T11:06:15.000Z");
const BOOT = Date.parse("2026-12-21T11:14:30.000Z");
const RECLAIM = Date.parse("2026-12-21T11:14:39.000Z");

const cfg = {
  agents: { list: [{ id: "main", default: true }, { id: "arc-manager" }, { id: "ops-manager" }, { id: "agy-pc-d2" }] },
} as PlayerOneConfig;

const harnessSteer = vi.hoisted(() => ({
  // No running harness turn to join, unless a test says so.
  outcome: (): Promise<string> => Promise.resolve("no-turn"),
}));

vi.mock("../../acp/harness-steer.js", () => ({
  harnessTurnIsComing: () => false,
  steerIntoHarnessTurnWhenItStarts: () => harnessSteer.outcome(),
}));

const fixture = vi.hoisted(() => {
  const state = { dir: "" };
  const sessions = new Map<string, Record<string, unknown>>();
  return {
    state,
    sessions,
    loadSessionEntry(sessionKey: string) {
      return {
        cfg,
        entry: sessions.get(sessionKey),
        canonicalKey: sessionKey,
        storePath: `${state.dir}/sessions.json`,
      };
    },
  };
});

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => fixture.loadSessionEntry(sessionKey),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) => fixture.sessions.get(sessionKey),
  loadSessionStore: () => Object.fromEntries(fixture.sessions.entries()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = fixture.sessions.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../steering.js", () => ({
  steerIntoActiveRun: () => false,
  steerSystemEntryIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../team-chat/reply-tool.js", () => ({
  giveTeamChatReplyTool: vi.fn(async () => undefined),
  teamChatReplyTool: () => "teammate_send",
}));

let envRestore: ReturnType<typeof captureEnv> | undefined;
let tmpDir = "";
const activeServices: Array<{ stop(): void }> = [];

function transcriptOf(sessionKey: string): string {
  return path.join(tmpDir, `${sessionKey.replaceAll(":", "_")}.jsonl`);
}

function seed(): void {
  for (const [sessionKey, sessionId] of [
    [LEAD, "s-lead"],
    [HARNESS, "s-harness"],
    [EMBEDDED, "s-embedded"],
  ] as const) {
    fs.writeFileSync(transcriptOf(sessionKey), "", "utf8");
    fixture.sessions.set(sessionKey, {
      sessionId,
      sessionFile: transcriptOf(sessionKey),
      messageOrigin: "operator",
      ...(sessionKey === LEAD ? {} : { spawnedBy: LEAD, reportsTo: LEAD }),
      // The metadata the ACP runtime writes on a harness's chat, without which it is no chat to send to.
      ...(sessionKey === HARNESS
        ? {
            acp: {
              backend: "acpx",
              agent: "agy-pc-d2",
              runtimeSessionName: sessionId,
              mode: "persistent",
              state: "idle",
              lastActivityAt: 1,
            },
          }
        : {}),
    });
  }
}

function sendRow(sessionKey: string, idempotencyKey: string) {
  return {
    sessionKey,
    idempotencyKey,
    steerMode: "interrupt" as const,
    input: {
      kind: "user" as const,
      text: "Fix the pool D lint reds on #1741.",
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: LEAD,
        sourceTool: "teammate",
        origin: "operator" as const,
      },
      teamChat: {
        record: {
          threadId: "8604e439-321a-4f3f-98b8-efefd7aac3d9",
          fromAgentId: "arc-manager",
          fromSessionKey: LEAD,
          toAgentId: "agy-pc-d2",
          toSessionKey: sessionKey,
          deliveryMode: "wake" as const,
          direction: "incoming" as const,
          replyId: `reply-${idempotencyKey}`,
        },
      },
    },
  };
}

type TranscriptRow = { message?: { role?: string; clientMessageId?: string; idempotencyKey?: string } };

function userRows(sessionKey: string, clientMessageId: string): TranscriptRow[] {
  return fs
    .readFileSync(transcriptOf(sessionKey), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as TranscriptRow)
    .filter((row) => row.message?.role === "user" && row.message.clientMessageId === clientMessageId);
}

/**
 * The user row a turn writes as it takes the session (`acp-turn-writer.ts`): keyed by the run id, and written no
 * second time when a row with that run id is already there.
 */
function writeUserRow(params: SubagentRunParams, at: number): void {
  const runId = params.idempotencyKey ?? "";
  const lines = fs.readFileSync(transcriptOf(params.sessionKey), "utf8");
  if (lines.includes(`"idempotencyKey":"${runId}"`)) {
    return;
  }
  const row = {
    type: "message",
    timestamp: new Date(at).toISOString(),
    message: {
      role: "user",
      content: params.message,
      clientMessageId: params.clientMessageId,
      idempotencyKey: runId,
    },
  };
  // And the team-chat guidance entry a teammate's message is delivered with, which the proof looks for beside it.
  const guidance = {
    type: "message",
    timestamp: new Date(at).toISOString(),
    message: {
      role: "user",
      content: "[system] team chat",
      idempotencyKey: `${params.clientMessageId}:team-chat-guidance`,
    },
  };
  fs.appendFileSync(transcriptOf(params.sessionKey), `${JSON.stringify(row)}\n${JSON.stringify(guidance)}\n`);
}

type HarnessTurn = "seat-wait" | "prompt-sent" | "drains-before-prompt" | "answers";

/** One gateway process, whose harness turns go as `turn` says. */
function startProcess(options: {
  clock: () => number;
  processStartedAt: number;
  turn: HarnessTurn;
  maxAttempts?: number;
}) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const dispatched: SubagentRunParams[] = [];
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger,
    now: options.clock,
    processStartedAt: options.processStartedAt,
    ...(options.maxAttempts ? { maxAttempts: options.maxAttempts } : {}),
    subagent: {
      waitForRun: vi.fn(async () => {
        if (options.turn === "seat-wait" || options.turn === "prompt-sent") {
          return await new Promise<never>(() => undefined);
        }
        if (options.turn === "drains-before-prompt") {
          throw new Error("ACP turn failed before completion.");
        }
        return { status: "ok" as const };
      }),
    },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      dispatched.push(params);
      const mark = createHarnessPromptMark({ sessionKey: params.sessionKey, clientMessageId: params.clientMessageId });
      mark.set();
      writeUserRow(params, options.clock());
      if (options.turn === "prompt-sent" || options.turn === "answers") {
        mark.sent();
      }
      if (options.turn === "drains-before-prompt") {
        // The restart's drain cuts the seat wait: the turn ends with its prompt unsent.
        markGatewayDraining("restart");
        mark.settle();
      }
      return { runId: params.idempotencyKey ?? "run" };
    }),
  });
  activeServices.push(service);
  return { service, store, logger, dispatched };
}

function infoLines(logger: { info: ReturnType<typeof vi.fn> }): string[] {
  return logger.info.mock.calls.map(([line]) => String(line));
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-harness-prompt-unsent-"));
  fixture.state.dir = tmpDir;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  fixture.sessions.clear();
  harnessSteer.outcome = () => Promise.resolve("no-turn");
  resetAllLanes();
  seed();
});

afterEach(() => {
  for (const service of activeServices.splice(0)) {
    service.stop();
  }
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  resetAllLanes();
  fixture.sessions.clear();
  envRestore?.restore();
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = "";
  }
});

/** Process one takes the send and dispatches its turn, which goes as `turn` says; then it ends as a crash does. */
async function firstProcess(sessionKey: string, key: string, turn: HarnessTurn) {
  let nowMs = SENT;
  const p1 = startProcess({ clock: () => nowMs, processStartedAt: SENT - 60 * 60_000, turn });
  p1.store.enqueue(sendRow(sessionKey, key), { now: nowMs });
  p1.service.start();
  await vi.waitFor(() => expect(p1.dispatched).toHaveLength(1));
  // The process dies with the turn in flight: nothing it would do on a clean end runs.
  p1.service.stop();
  return p1;
}

function secondProcess(turn: HarnessTurn, maxAttempts?: number) {
  return startProcess({ clock: () => RECLAIM, processStartedAt: BOOT, turn, ...(maxAttempts ? { maxAttempts } : {}) });
}

describe("a harness turn cut before its prompt went", () => {
  it("runs the message again once after a crash in the seat wait, with the same run id, one row and its stamps", async () => {
    const p1 = await firstProcess(HARNESS, "teammate:toolu_seat", "seat-wait");
    expect(userRows(HARNESS, "teammate:toolu_seat")).toHaveLength(1);
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_seat")).toBe(true);

    const p2 = secondProcess("answers");
    p2.service.start();
    await p2.service.drainNow();
    await p2.service.waitForIdle();

    expect(p2.dispatched).toHaveLength(1);
    // The same run id, so the turn's writer finds its row and writes none.
    expect(p2.dispatched[0]?.idempotencyKey).toBe(p1.dispatched[0]?.idempotencyKey);
    expect(p2.dispatched[0]?.clientMessageId).toBe("teammate:toolu_seat");
    // Provenance as it was accepted (#1079).
    expect(p2.dispatched[0]?.inputProvenance).toEqual(p1.dispatched[0]?.inputProvenance);
    expect(p2.dispatched[0]?.inputProvenance).toMatchObject({ sourceSessionKey: LEAD, origin: "operator" });
    expect(userRows(HARNESS, "teammate:toolu_seat")).toHaveLength(1);
    expect(infoLines(p2.logger).some((line) => line.includes("evt=session-input-harness-prompt-unsent"))).toBe(true);
    expect(p2.store.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "teammate:toolu_seat" }).status).toBe(
      "processed",
    );
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_seat")).toBe(false);
  });

  it("does not run it again when the prompt went before the crash", async () => {
    await firstProcess(HARNESS, "teammate:toolu_sent", "prompt-sent");
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_sent")).toBe(false);

    const p2 = secondProcess("answers");
    p2.service.start();
    await p2.service.drainNow();
    await p2.service.waitForIdle();

    expect(p2.dispatched).toHaveLength(0);
    expect(p2.store.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "teammate:toolu_sent" }).status).toBe(
      "processed",
    );
  });

  it("holds a turn cut while the gateway drains for the next process, which runs it once with no second row", async () => {
    let nowMs = SENT;
    const p1 = startProcess({ clock: () => nowMs, processStartedAt: SENT - 60 * 60_000, turn: "drains-before-prompt" });
    p1.store.enqueue(sendRow(HARNESS, "teammate:toolu_drain"), { now: nowMs });
    p1.service.start();
    await vi.waitFor(() =>
      expect(infoLines(p1.logger).some((line) => line.includes("reason=turn-failed-during-drain"))).toBe(true),
    );
    expect(p1.dispatched).toHaveLength(1);
    expect(userRows(HARNESS, "teammate:toolu_drain")).toHaveLength(1);
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_drain")).toBe(true);
    p1.service.stop();
    // The restart: a new process, no longer draining.
    resetAllLanes();
    nowMs = RECLAIM;

    const p2 = secondProcess("answers");
    p2.service.start();
    await p2.service.drainNow();
    await p2.service.waitForIdle();

    expect(p2.dispatched).toHaveLength(1);
    expect(p2.dispatched[0]?.idempotencyKey).toBe(p1.dispatched[0]?.idempotencyKey);
    expect(userRows(HARNESS, "teammate:toolu_drain")).toHaveLength(1);
    expect(p2.store.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "teammate:toolu_drain" }).status).toBe(
      "processed",
    );
  });
});

describe("a message rerun into a running harness turn", () => {
  it("takes the mark off when it joins the turn, so a restart before the queue settles it does not run it twice", async () => {
    await firstProcess(HARNESS, "teammate:toolu_join", "seat-wait");
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_join")).toBe(true);

    // Process two finds a turn running on the harness and joins the message to it; it stops before it settles the row.
    let joined: (outcome: string) => void = () => {};
    let asked = false;
    harnessSteer.outcome = () =>
      new Promise<string>((resolve) => {
        asked = true;
        joined = resolve;
      });
    const p2 = secondProcess("answers");
    p2.service.start();
    void p2.service.drainNow();
    await vi.waitFor(() => expect(asked).toBe(true));
    p2.service.stop();
    joined("injected");
    await vi.waitFor(() =>
      expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_join")).toBe(false),
    );
    expect(p2.dispatched).toHaveLength(0);

    // Process three finds the row unsettled, and the transcript row now counts: it is not run again.
    harnessSteer.outcome = () => Promise.resolve("no-turn");
    const p3 = startProcess({ clock: () => RECLAIM + 60_000, processStartedAt: RECLAIM + 30_000, turn: "answers" });
    p3.service.start();
    await p3.service.drainNow();
    await p3.service.waitForIdle();
    expect(p3.dispatched).toHaveLength(0);
    expect(p3.store.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "teammate:toolu_join" }).status).toBe(
      "processed",
    );
  });
});

describe("what stays as it was", () => {
  it("proves a row with no mark (an embedded session, or a row queued before the mark) from the transcript as before", async () => {
    let nowMs = SENT;
    const p1 = startProcess({ clock: () => nowMs, processStartedAt: SENT - 60 * 60_000, turn: "seat-wait" });
    p1.store.enqueue(sendRow(EMBEDDED, "teammate:toolu_old"), { now: nowMs });
    // The row is in the transcript, written by a turn that set no mark.
    writeUserRow(
      {
        sessionKey: EMBEDDED,
        message: "Fix the pool D lint reds on #1741.",
        idempotencyKey: "run-old",
        clientMessageId: "teammate:toolu_old",
      } as SubagentRunParams,
      nowMs + 1000,
    );
    // Claimed by process one, which then dies holding the lease.
    expect(p1.store.claimReadyHeads({ owner: "process-one", now: nowMs, leaseMs: 30_000, limit: 5 })).toHaveLength(1);

    const p2 = secondProcess("answers");
    p2.service.start();
    await p2.service.drainNow();
    await p2.service.waitForIdle();

    expect(p2.dispatched).toHaveLength(0);
    expect(infoLines(p2.logger).some((line) => line.includes("evt=session-input-harness-prompt-unsent"))).toBe(false);
    expect(p2.store.deliveryStatus({ sessionKey: EMBEDDED, idempotencyKey: "teammate:toolu_old" }).status).toBe(
      "processed",
    );
  });

  it("tells the sender when the session was deleted before the message could run again", async () => {
    await firstProcess(HARNESS, "teammate:toolu_gone", "seat-wait");
    fixture.sessions.delete(HARNESS);

    const p2 = secondProcess("answers", 1);
    p2.service.start();
    await p2.service.drainNow();
    await p2.service.waitForIdle();

    // The only turn is the sender's notice, to the lead.
    expect(p2.dispatched.map((run) => run.sessionKey)).toEqual([LEAD]);
    expect(p2.store.deliveryStatus({ sessionKey: HARNESS, idempotencyKey: "teammate:toolu_gone" }).status).toBe(
      "dropped",
    );
    const said = [...p2.logger.warn.mock.calls, ...p2.logger.info.mock.calls].map(([line]) => String(line));
    expect(said.some((line) => line.includes("dropped after 1 attempts"))).toBe(true);
    // The sender's notice is queued to it.
    expect(said.some((line) => line.includes("evt=session-input-sender-notice") && line.includes(LEAD))).toBe(true);
  });
});

describe("the not-yet-sent mark never outlives its turn", () => {
  function enqueue(key: string): void {
    createSessionInputQueueStore(getPlayerOneDb()).enqueue(sendRow(HARNESS, key), { now: SENT });
  }

  it("is taken off when the prompt goes", () => {
    enqueue("teammate:toolu_a");
    const mark = createHarnessPromptMark({ sessionKey: HARNESS, clientMessageId: "teammate:toolu_a" });
    mark.set();
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_a")).toBe(true);
    mark.sent();
    mark.settle();
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_a")).toBe(false);
  });

  it("is taken off when the turn ends before its prompt and the gateway is not draining", () => {
    enqueue("teammate:toolu_b");
    const mark = createHarnessPromptMark({
      sessionKey: HARNESS,
      clientMessageId: "teammate:toolu_b",
      draining: () => false,
    });
    mark.set();
    mark.settle();
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_b")).toBe(false);
  });

  it("stays when the turn ends before its prompt while the gateway drains", () => {
    enqueue("teammate:toolu_c");
    const mark = createHarnessPromptMark({
      sessionKey: HARNESS,
      clientMessageId: "teammate:toolu_c",
      draining: () => true,
    });
    mark.set();
    mark.settle();
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_c")).toBe(true);
  });

  it("does nothing for a message sent straight (not queued) or a system turn", () => {
    enqueue("teammate:toolu_d");
    createHarnessPromptMark({ sessionKey: HARNESS, clientMessageId: "chat-send:other" }).set();
    createHarnessPromptMark({ sessionKey: HARNESS }).set();
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "teammate:toolu_d")).toBe(false);
    expect(isHarnessPromptPending(getPlayerOneDb(), HARNESS, "chat-send:other")).toBe(false);
  });
});

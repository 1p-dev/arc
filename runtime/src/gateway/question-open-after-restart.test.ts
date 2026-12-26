import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playerOneStatePath } from "../canon/paths.js";
import {
  askOperator,
  recordOperatorRequestDelivery,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../channels/operator/registry.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../config/sessions.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { TURN_START_MESSAGE_FIELD } from "../sessions/turn-start-stamp.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../test-helpers/state-dir-env.js";
import { recoverInterruptedRuns } from "./active-runs.js";
import { composeQuestionOpenNotice } from "./question-open-after-restart.js";

// Through the real start recovery, question store and transcript: only the queue is stated.

const CHAT = "agent:main:telegram:tg-main:direct:555000123";
const OPERATORS = { kind: "external_user", origin: "operator" };
const LINE = "Arc restarted while your last message was being handled";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir = "";
let transcript = "";

type Row = { id: string; turn: string; message?: Record<string, unknown>; joined?: Record<string, unknown> };

/** A transcript whose rows are written an hour from now, so every question asked in a test came before them. */
function writeTranscript(rows: Row[], at = Date.now() + 3_600_000): void {
  const timestamp = new Date(at).toISOString();
  const header = { type: "session", version: 3, id: "session", timestamp, cwd: stateDir };
  const entries = rows.map((row, index) => ({
    id: row.id,
    parentId: index === 0 ? null : rows[index - 1]?.id,
    timestamp,
    ...(row.joined
      ? {
          type: "custom_message",
          customType: "player-one.mid_turn_message",
          content: "text",
          display: false,
          details: { source: "user", inputProvenance: row.joined, [TURN_START_MESSAGE_FIELD]: row.turn },
        }
      : { type: "message", message: { ...row.message, [TURN_START_MESSAGE_FIELD]: row.turn } }),
  }));
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, `${[header, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const user = (id: string, turn: string, provenance?: unknown): Row => ({
  id,
  turn,
  message: { role: "user", content: [{ type: "text", text: "Yes" }], ...(provenance ? { provenance } : {}) },
});
const reply = (id: string, turn: string): Row => ({
  id,
  turn,
  message: { role: "assistant", content: [{ type: "text", text: "Working on it" }] },
});

async function seedChat(turn: { id: string; origin: string }): Promise<void> {
  await upsertSessionStoreEntry({
    storePath: playerOneStatePath("agents", "main", "sessions", "sessions.json"),
    sessionKey: CHAT,
    entry: {
      sessionId: "session",
      sessionFile: transcript,
      updatedAt: 1,
      lastTurnStart: { sessionId: "session", turnStartId: turn.id, origin: turn.origin },
    } as never,
  });
}

async function ask(question: string): Promise<void> {
  const { requestId } = await askOperator({
    question,
    source: { kind: "agent", agentId: "ops" },
    channels: [],
  });
  recordOperatorRequestDelivery({
    requestId,
    channel: "telegram",
    accountId: "tg-main",
    conversationId: "555000123",
    messageId: `msg-${question}`,
    sessionKey: CHAT,
  });
}

async function start(): Promise<void> {
  fs.writeFileSync(
    path.join(stateDir, "active-runs.json"),
    JSON.stringify([{ sessionKey: CHAT, runId: "cut-off", instanceId: "previous", startedAt: Date.now() }]),
  );
  const deliver = vi.fn(() => ({ deliveryId: "d", status: "queued" as const }));
  await recoverInterruptedRuns({ deliver, deliverWithRunAuthority: () => deliver() });
  expect(deliver).toHaveBeenCalledOnce();
}

const notices = () =>
  fs
    .readFileSync(transcript, "utf8")
    .split("\n")
    .filter((line) => line.includes(LINE));

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "question-open-"));
  setStateDirEnv(stateDir);
  clearSessionStoreCacheForTest();
  setOrchestrationDbPathForTests(":memory:");
  setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
  setOperatorOutboundSender(null);
  transcript = path.join(stateDir, "agents", "main", "sessions", "session.jsonl");
});

afterEach(() => {
  stopOperatorDeadlineTimer();
  setOperatorConfigReader(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  clearSessionStoreCacheForTest();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("a restart that cuts short the turn handling the operator's message", () => {
  it("leaves one line in the chat naming the question that is still open", async () => {
    await ask("Send the invoice today?");
    writeTranscript([user("a", "turn-1", OPERATORS), reply("b", "turn-1")]);
    await seedChat({ id: "turn-1", origin: "operator" });
    await start();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("Send the invoice today?");
    expect(notices()[0]).toContain('"source":"operator-question-open"');
    await start();
    expect(notices()).toHaveLength(1);
  });

  it("counts a message that joined a turn somebody else's message started", async () => {
    await ask("Send the invoice today?");
    writeTranscript([
      user("a", "turn-1", { kind: "inter_session", origin: "operator" }),
      reply("b", "turn-1"),
      { id: "c", turn: "turn-1", joined: OPERATORS },
    ]);
    await seedChat({ id: "turn-1", origin: "operator" });
    await start();
    expect(notices()).toHaveLength(1);
  });

  it("writes nothing when the operator wrote only in an earlier turn", async () => {
    await ask("Send the invoice today?");
    writeTranscript([
      user("a", "turn-1", OPERATORS),
      reply("b", "turn-1"),
      user("c", "turn-2", { kind: "inter_session", origin: "operator" }),
      reply("d", "turn-2"),
    ]);
    await seedChat({ id: "turn-2", origin: "operator" });
    await start();
    expect(notices()).toEqual([]);
  });

  it("writes nothing for a turn a contact's message started", async () => {
    await ask("Send the invoice today?");
    writeTranscript([user("a", "turn-1", { kind: "external_user", origin: "direct" })]);
    await seedChat({ id: "turn-1", origin: "direct" });
    await start();
    expect(notices()).toEqual([]);
  });

  it("writes nothing when no question waits, or it was asked after the message", async () => {
    writeTranscript([user("a", "turn-1", OPERATORS)], Date.now() - 3_600_000);
    await seedChat({ id: "turn-1", origin: "operator" });
    await start();
    await ask("Send the invoice today?");
    await start();
    expect(notices()).toEqual([]);
  });
});

describe("the line's words", () => {
  it("names one question, or the first three and how many more", () => {
    expect(composeQuestionOpenNotice(["Send  it\ntoday?"])).toBe(
      "Arc restarted while your last message was being handled, and this question is still open: “Send it today?”. If you had answered it, please answer again, here or in the Inbox.",
    );
    expect(composeQuestionOpenNotice(["A?", "B?", "C?", "D?"])).toBe(
      "Arc restarted while your last message was being handled, and these questions are still open: “A?”, “B?”, “C?” and 1 more. If you had answered one of them, please answer again, here or in the Inbox.",
    );
  });
});

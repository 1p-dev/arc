import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { hasOtherInputSince, noteTurnMessage, readOtherInputSince } from "./bash-tools.exec-wake-other-input.js";

vi.mock("../player-one-db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../player-one-db/database.js")>()),
  getPlayerOneDb: () => db,
}));

const CHAT = "agent:ops:main";
const SINCE = 1_800_000_000_000;

let db: DatabaseSync;

beforeEach(() => {
  db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
});

function addReceipt(key: string, completedAt: number, sessionKey = CHAT): void {
  db.prepare(
    `INSERT INTO session_input_receipts (session_key, idempotency_key, delivery_id, outcome, completed_at)
     VALUES (?, ?, ?, 'processed', ?)`,
  ).run(sessionKey, key, `delivery-${key}`, completedAt);
}

function addQueued(key: string, createdAt: number): void {
  db.prepare(
    `INSERT INTO session_input_queue
       (delivery_id, session_key, idempotency_key, input_kind, payload_json, available_at, created_at, updated_at)
     VALUES (?, ?, ?, 'system', '{}', ?, ?, ?)`,
  ).run(`delivery-${key}`, CHAT, key, createdAt, createdAt, createdAt);
}

function addPersonMessage(at: number): void {
  const iso = new Date(at).toISOString();
  db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, lastExternalUserAt, createdAt, updatedAt)
     VALUES (?, '', 'ops', ?, ?, ?)`,
  ).run(CHAT, iso, iso, iso);
}

function addOwnerChannelMessage(at: number, sessionKey = CHAT): void {
  db.prepare(
    `INSERT INTO session_operator_last (operator_id, session_key, last_at, agent_id) VALUES ('owner', ?, ?, 'ops')`,
  ).run(sessionKey, new Date(at).toISOString());
}

describe("whether anything but its own command exits reached a chat", () => {
  it("finds nothing in a chat nothing reached", () => {
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(false);
  });

  it("does not count single exits and summaries, handled or waiting", () => {
    addReceipt("exec-completion:one", SINCE + 1);
    addReceipt("exec-completion-summary:two", SINCE + 2);
    addQueued("exec-completion:three", SINCE + 3);
    addQueued("exec-completion-summary:four:repeat-1", SINCE + 4);
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(false);
  });

  it("counts another input that was handled", () => {
    addReceipt("teammate:message-1", SINCE + 1);
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(true);
  });

  it("counts another input that is still waiting", () => {
    addQueued("timer:one", SINCE + 1);
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(true);
  });

  it("counts a message a person wrote", () => {
    addPersonMessage(SINCE + 1);
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(true);
  });

  it("counts a message the owner wrote on a channel", () => {
    addOwnerChannelMessage(SINCE + 1);
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(true);
  });

  it("counts a message that starts a turn, whoever wrote it, in its own chat only", () => {
    const chat = "agent:ops:telegram:direct:42";
    expect(hasOtherInputSince(chat, SINCE)).toBe(false);
    noteTurnMessage(chat, SINCE);
    expect(hasOtherInputSince(chat, SINCE)).toBe(false);
    noteTurnMessage(chat, SINCE + 1);
    expect(hasOtherInputSince(chat, SINCE)).toBe(true);
    expect(hasOtherInputSince(CHAT, SINCE)).toBe(false);
  });

  it("does not count what came earlier, or what reached another chat", () => {
    addReceipt("teammate:message-1", SINCE);
    addQueued("timer:one", SINCE);
    addPersonMessage(SINCE);
    addOwnerChannelMessage(SINCE);
    addOwnerChannelMessage(SINCE + 1, "agent:ops:other");
    addReceipt("teammate:message-2", SINCE + 1, "agent:ops:other");
    expect(readOtherInputSince(db, CHAT, SINCE)).toBe(false);
  });
});

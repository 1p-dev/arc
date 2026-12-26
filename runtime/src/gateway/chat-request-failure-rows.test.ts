import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDEMPOTENCY_TAIL_BYTES } from "../sessions/transcript-idempotency.js";
import * as lineStream from "../sessions/transcript-line-stream.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { findChatRequestRows, findChatRequestRowsInTail } from "./chat-request-failure-rows.js";

const KEY = "request-1";
const userRow = { type: "message", id: "u", message: { role: "user", content: "hi", clientMessageId: KEY } };
const errorRow = { type: "message", id: "e", message: { role: "user", idempotencyKey: `${KEY}:system-error` } };
const longTurn = Array.from({ length: 12 }, (_, index) => ({
  type: "message",
  id: `tool-${index}`,
  message: { role: "toolResult", content: "r".repeat(IDEMPOTENCY_TAIL_BYTES / 8) },
}));

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-request-rows-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function transcript(rows: unknown[]): string {
  const file = path.join(dir, "chat.jsonl");
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return file;
}

describe("findChatRequestRows", () => {
  it("finds rows that lie further back than the tail", async () => {
    const file = transcript([userRow, errorRow, ...longTurn]);
    expect(findChatRequestRowsInTail(file, KEY)).toEqual({ userTurn: false, systemError: false, wholeFile: false });
    expect(await findChatRequestRows(file, KEY)).toEqual({ userTurn: true, systemError: true });
  });

  it("reads only the tail when the tail has the user row", async () => {
    const rest = vi.spyOn(lineStream, "readTranscriptLinesOffLoop");
    const file = transcript([...longTurn, userRow]);
    expect(await findChatRequestRows(file, KEY)).toEqual({ userTurn: true, systemError: false });
    expect(rest).not.toHaveBeenCalled();
  });

  it("knows the user row by its own key, its client id or a mid-turn message, and nothing else by them", async () => {
    const byOwnKey = { type: "message", id: "u", message: { role: "user", idempotencyKey: KEY } };
    const midTurn = {
      type: "custom_message",
      customType: MID_TURN_MESSAGE_CUSTOM_TYPE,
      details: { clientMessageId: KEY },
    };
    const quoted = { type: "message", id: "q", message: { role: "user", content: `about ${KEY}` } };
    for (const [row, userTurn] of [
      [byOwnKey, true],
      [userRow, true],
      [midTurn, true],
      [quoted, false],
      [errorRow, false],
    ] as const) {
      expect((await findChatRequestRows(transcript([row]), KEY)).userTurn).toBe(userTurn);
    }
  });

  it("finds a key that JSON escapes, skips a half-written line, and answers no for a missing file", async () => {
    const key = 'a "quoted" \\ key';
    const file = transcript([{ type: "message", message: { role: "user", idempotencyKey: key } }]);
    fs.appendFileSync(file, '{"type":"message","mess');
    expect(await findChatRequestRows(file, key)).toEqual({ userTurn: true, systemError: false });
    expect(await findChatRequestRows(path.join(dir, "gone.jsonl"), key)).toEqual({
      userTurn: false,
      systemError: false,
    });
  });
});

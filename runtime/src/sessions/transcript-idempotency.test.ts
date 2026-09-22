import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findClientMessageInTranscriptTail,
  findIdempotentEntryInTranscriptTail,
  findIdempotentEntryInTranscriptTailSync,
  IDEMPOTENCY_TAIL_BYTES,
} from "./transcript-idempotency.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "./transcript-records.js";

/**
 * The bounded idempotency window, and the pre-change whole-file scan it
 * replaced on the delivery mirror, asked the same questions.
 *
 * `legacyWholeFileScan` below is the outbound mirror's implementation as it
 * stood before this change: read the whole transcript, split it, `JSON.parse`
 * every line. It is kept here so the two can be compared answer for answer on
 * the same fixtures, which is the only way to say the window changed the cost
 * and not the result.
 */
function legacyWholeFileScan(transcriptPath: string, idempotencyKey: string): string | undefined {
  try {
    const raw = fs.readFileSync(transcriptPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as { id?: unknown; message?: { idempotencyKey?: unknown } };
        if (parsed.message?.idempotencyKey === idempotencyKey && typeof parsed.id === "string" && parsed.id) {
          return parsed.id;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-idem-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeTranscript(lines: object[], name = "session.jsonl"): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

function entry(id: string, idempotencyKey?: string, pad = 0): object {
  return {
    type: "message",
    id,
    parentId: null,
    message: {
      role: "user",
      content: "x".repeat(pad),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  };
}

describe("transcript idempotency window", () => {
  it("finds a key near the end and returns the entry id, sync and async alike", async () => {
    const file = writeTranscript([entry("a"), entry("b", "k-b"), entry("c")]);
    expect(findIdempotentEntryInTranscriptTailSync(file, "k-b")).toEqual({ entryId: "b" });
    await expect(findIdempotentEntryInTranscriptTail(file, "k-b")).resolves.toEqual({ entryId: "b" });
    expect(legacyWholeFileScan(file, "k-b")).toBe("b");
  });

  it("answers undefined for a key that is not there, and both arms agree", async () => {
    const file = writeTranscript([entry("a"), entry("b", "k-b")]);
    expect(findIdempotentEntryInTranscriptTailSync(file, "k-z")).toBeUndefined();
    await expect(findIdempotentEntryInTranscriptTail(file, "k-z")).resolves.toBeUndefined();
    expect(legacyWholeFileScan(file, "k-z")).toBeUndefined();
  });

  it("agrees with the whole-file scan on every key of a transcript inside the window", async () => {
    // A file comfortably under the window: here the bounded read IS the whole
    // read, so every answer must match the pre-change one exactly.
    const keys = Array.from({ length: 200 }, (_, index) => `k-${index}`);
    const file = writeTranscript(keys.map((key, index) => entry(`e${index}`, key, 200)));
    expect(fs.statSync(file).size).toBeLessThan(IDEMPOTENCY_TAIL_BYTES);

    for (const key of [...keys, "k-absent"]) {
      const expected = legacyWholeFileScan(file, key);
      expect(findIdempotentEntryInTranscriptTailSync(file, key)?.entryId).toBe(expected);
      await expect(findIdempotentEntryInTranscriptTail(file, key).then((m) => m?.entryId)).resolves.toBe(expected);
    }
  });

  it("reads the window, not the file, and drops the entry the seek landed inside", async () => {
    // Two megabytes of padding before the keyed entry, so the window starts
    // mid-entry and the first partial line has to be discarded rather than fed
    // to JSON.parse -- and the key that sits in the last kilobyte is still found.
    const padding = Array.from({ length: 40 }, (_, index) => entry(`pad${index}`, `pad-${index}`, 50_000));
    const file = writeTranscript([...padding, entry("tail", "k-tail")]);
    expect(fs.statSync(file).size).toBeGreaterThan(IDEMPOTENCY_TAIL_BYTES);

    expect(findIdempotentEntryInTranscriptTailSync(file, "k-tail")).toEqual({ entryId: "tail" });
    await expect(findIdempotentEntryInTranscriptTail(file, "k-tail")).resolves.toEqual({ entryId: "tail" });

    // And the deliberate difference, stated rather than discovered: a key more
    // than IDEMPOTENCY_TAIL_BYTES back is outside the window. The whole-file
    // scan found it; this does not, by the same reasoning
    // `gateway/system-entry.ts` has run with -- dedup guards a duplicate SEND,
    // which arrives seconds after the original, never megabytes later.
    expect(legacyWholeFileScan(file, "pad-0")).toBe("pad0");
    expect(findIdempotentEntryInTranscriptTailSync(file, "pad-0")).toBeUndefined();
    await expect(findIdempotentEntryInTranscriptTail(file, "pad-0")).resolves.toBeUndefined();
  });

  it("skips a malformed or half-written line and keeps scanning", async () => {
    const file = path.join(dir, "ragged.jsonl");
    fs.writeFileSync(
      file,
      `${JSON.stringify(entry("a"))}\nnot json at all\n\n${JSON.stringify(entry("b", "k-b"))}\n{"half":\n`,
    );
    expect(findIdempotentEntryInTranscriptTailSync(file, "k-b")).toEqual({ entryId: "b" });
    await expect(findIdempotentEntryInTranscriptTail(file, "k-b")).resolves.toEqual({ entryId: "b" });
  });

  it("treats an unreadable or empty transcript as not present", async () => {
    const missing = path.join(dir, "gone.jsonl");
    expect(findIdempotentEntryInTranscriptTailSync(missing, "k")).toBeUndefined();
    await expect(findIdempotentEntryInTranscriptTail(missing, "k")).resolves.toBeUndefined();

    const empty = path.join(dir, "zero.jsonl");
    fs.writeFileSync(empty, "");
    expect(findIdempotentEntryInTranscriptTailSync(empty, "k")).toBeUndefined();
    await expect(findIdempotentEntryInTranscriptTail(empty, "k")).resolves.toBeUndefined();
  });

  it("matches a keyed entry that carries no id, without claiming one", async () => {
    const file = writeTranscript([{ type: "message", parentId: null, message: { role: "user", idempotencyKey: "k" } }]);
    expect(findIdempotentEntryInTranscriptTailSync(file, "k")).toEqual({});
    await expect(findIdempotentEntryInTranscriptTail(file, "k")).resolves.toEqual({});
    // The gateway twin asks a boolean of exactly this, and must still say yes.
    expect(findIdempotentEntryInTranscriptTailSync(file, "k") !== undefined).toBe(true);
  });

  it("finds a delivered message by its client id, as a user row or as a mid-turn message, and nothing else by it", async () => {
    const file = writeTranscript([
      {
        type: "message",
        id: "u-1",
        parentId: null,
        message: { role: "user", content: "hello", clientMessageId: "a2a:message:g:c:m-1" },
      },
      // A message that joined a turn already running is a custom row, and carries the same key in its details.
      {
        type: "custom_message",
        id: "c-1",
        customType: MID_TURN_MESSAGE_CUSTOM_TYPE,
        details: { clientMessageId: "a2a:message:g:c:m-2" },
      },
      // The same string in the OTHER key's place is an idempotent entry, not a delivered message.
      { type: "message", id: "s-1", parentId: null, message: { role: "user", idempotencyKey: "a2a:message:g:c:m-3" } },
    ]);
    await expect(findClientMessageInTranscriptTail(file, "a2a:message:g:c:m-1")).resolves.toEqual({ entryId: "u-1" });
    await expect(findClientMessageInTranscriptTail(file, "a2a:message:g:c:m-2")).resolves.toEqual({ entryId: "c-1" });
    await expect(findClientMessageInTranscriptTail(file, "a2a:message:g:c:m-3")).resolves.toBeUndefined();
    await expect(
      findClientMessageInTranscriptTail(path.join(dir, "absent.jsonl"), "a2a:message:g:c:m-1"),
    ).resolves.toBeUndefined();
    // And the idempotency question is not answered by a client id.
    await expect(findIdempotentEntryInTranscriptTail(file, "a2a:message:g:c:m-1")).resolves.toBeUndefined();
  });
});

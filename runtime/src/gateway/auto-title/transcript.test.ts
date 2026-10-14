/**
 * Reading a real transcript through the titler's filter.
 *
 * conversation.test.ts pins the rules against message records; this drives them
 * from a JSONL file on disk, which is where the bounded read, the malformed row
 * and the non-message row actually happen.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTO_TITLE_HEAD_LINES, readAutoTitleMessages } from "./transcript.js";

describe("readAutoTitleMessages", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-title-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeTranscript(rows: unknown[]): string {
    const file = path.join(root, "session.jsonl");
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    return file;
  }

  it("keeps the conversation and drops everything else", async () => {
    const file = writeTranscript([
      { type: "session", sessionId: "s1" },
      { message: { role: "user", content: "[[oc:tools-loaded]]" } },
      { message: { role: "user", content: "how do I export invoices" } },
      { message: { role: "assistant", content: [{ type: "toolCall", name: "read_file" }] } },
      { message: { role: "user", content: [{ type: "toolResult", toolCallId: "t1", output: "rows" }] } },
      { message: { role: "user", content: "[system] Model fell back.", playerOneSystem: { type: "model-fallback" } } },
      { message: { role: "assistant", content: [{ type: "text", text: "Use the export button." }] } },
      { type: "compaction", summary: "earlier" },
    ]);

    expect(await readAutoTitleMessages(file)).toEqual([
      { role: "user", text: "how do I export invoices" },
      { role: "assistant", text: "Use the export button." },
    ]);
  });

  it("skips a malformed row rather than giving up on the chat", async () => {
    const file = path.join(root, "broken.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ message: { role: "user", content: "first" } }),
        "{ not json",
        "",
        JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "second" }] } }),
      ].join("\n") + "\n",
    );

    expect(await readAutoTitleMessages(file)).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "second" },
    ]);
  });

  it("reads no further than the head, however long the chat gets", async () => {
    const rows: unknown[] = [];
    for (let i = 0; i < AUTO_TITLE_HEAD_LINES * 3; i++) {
      rows.push({ message: { role: "user", content: `message ${i}` } });
    }
    const messages = await readAutoTitleMessages(writeTranscript(rows));
    // Exactly the limit, not merely at most it: `toBeLessThanOrEqual` would
    // also pass for a reader that quietly returned nothing.
    expect(messages).toHaveLength(AUTO_TITLE_HEAD_LINES);
    expect(messages[0]).toEqual({ role: "user", text: "message 0" });
    expect(messages.at(-1)).toEqual({ role: "user", text: `message ${AUTO_TITLE_HEAD_LINES - 1}` });
  });

  it("treats a transcript it cannot read as nothing to title from", async () => {
    expect(await readAutoTitleMessages(path.join(root, "absent.jsonl"))).toEqual([]);
  });
});

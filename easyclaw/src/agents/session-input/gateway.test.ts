import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { transcriptHasSessionInputDelivery } from "./gateway.js";

const tempDirs: string[] = [];

function writeTranscript(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-transcript-"));
  tempDirs.push(dir);
  const transcript = path.join(dir, "session.jsonl");
  fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return transcript;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("session input transcript identity", () => {
  it("recognises system, direct user and active-steer delivery identities", () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "system", idempotencyKey: "system-1" } },
      { message: { role: "user", content: "user", clientMessageId: "user-1" } },
      {
        type: "custom_message",
        customType: "openclaw.mid_turn_message",
        details: { displayText: "steered", clientMessageId: "steer-1" },
      },
    ]);

    expect(transcriptHasSessionInputDelivery(transcript, "system-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "user-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "steer-1")).toBe(true);
    expect(transcriptHasSessionInputDelivery(transcript, "missing")).toBe(false);
  });

  it("only scans the bounded recent tail of a large transcript", () => {
    const transcript = writeTranscript([
      { message: { role: "user", content: "old", clientMessageId: "old-delivery" } },
      { message: { role: "user", content: "x".repeat(1024 * 1024 + 128) } },
      { message: { role: "user", content: "recent", clientMessageId: "recent-delivery" } },
    ]);

    expect(transcriptHasSessionInputDelivery(transcript, "old-delivery")).toBe(false);
    expect(transcriptHasSessionInputDelivery(transcript, "recent-delivery")).toBe(true);
  });
});

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpTurnTranscriptWriter } from "../../commands/acp-turn-writer.js";
import { normalizeSystemEntryMeta } from "../../sessions/system-entry.js";
import { harnessNudgeRow } from "./deliver.js";

/**
 * A nudge's chat row, written by the running turn's own writer as a steered message is (`writeSteered`): in place,
 * between what the turn wrote before and after, and kept on disk as Arc's typed system notice, which the chat draws as
 * a strip, never as anyone's message.
 */

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("a nudge's row in the harness's chat", () => {
  it("is written in place by the turn's writer, as Arc's system notice", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "harness-nudge-row-"));
    dirs.push(dir);
    const writer = createAcpTurnTranscriptWriter({
      runId: "run-1",
      live: false,
      sessionId: "s1",
      sessionKey: "agent:claude:acp:n1",
      sessionEntry: { sessionId: "s1", updatedAt: 1 },
      storePath: path.join(dir, "sessions.json"),
      sessionAgentId: "claude",
      sessionCwd: dir,
      userText: "Do the work.",
      secretValues: async () => [],
      turnUsage: () => undefined,
    });
    await writer.start();
    writer.onEvent({ type: "text_delta", text: "Before.", stream: "output" });
    const row = harnessNudgeRow({ rule: "R1", chatText: "Search memory for this area first." });
    await writer.writeSteered(row as unknown as Record<string, unknown>);
    writer.onEvent({ type: "text_delta", text: "After.", stream: "output" });
    await writer.settle({ interrupted: false });

    const files = (await fs.readdir(dir, { recursive: true })).filter((name) => String(name).endsWith(".jsonl"));
    const rows = (await Promise.all(files.map((name) => fs.readFile(path.join(dir, String(name)), "utf8"))))
      .join("\n")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as Record<string, unknown>);

    expect(rows.map((message) => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const nudge = rows[2];
    expect(nudge).toMatchObject({
      content: "[system] Search memory for this area first.",
      provenance: { kind: "internal_system" },
    });
    expect(normalizeSystemEntryMeta(nudge?.playerOneSystem)).toMatchObject({
      type: "system-notice",
      data: { source: "harness-nudge", rule: "R1" },
    });
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compactedSinceOnBranch, readCompactedSinceRequest } from "./compaction-idle-transcript.js";

/**
 * A compaction never moves a session's stored last request, so the idle
 * timer reads the end of the transcript before it compacts, or it would
 * compact a session its trigger or "Compact now" already compacted.
 */

type Entry = Record<string, unknown> & { id: string; parentId: string | null };

function readerOver(entries: Entry[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return { getLeafEntry: () => entries.at(-1), getEntry: (id: string) => byId.get(id) };
}

function chain(...items: Array<Record<string, unknown>>): Entry[] {
  return items.map((item, index) => ({ id: `e${index}`, parentId: index === 0 ? null : `e${index - 1}`, ...item }));
}

// Well before the clock the real transcript stamps its entries with.
const STARTED_AT = Date.parse("2026-01-01T10:00:00.000Z");
const reply = (timestamp: number) => ({ type: "message", message: { role: "assistant", timestamp } });
const status = { type: "message", message: { role: "user", timestamp: STARTED_AT + 1_000 } };
const compaction = (at: number) => ({ type: "compaction", timestamp: new Date(at).toISOString() });

describe("whether a session was compacted since its last request", () => {
  it("is no when the walk reaches the request's own reply first", () => {
    expect(
      compactedSinceOnBranch(readerOver(chain(reply(STARTED_AT - 5_000), reply(STARTED_AT), status)), STARTED_AT),
    ).toBe(false);
  });

  it("is yes for a compaction after the reply, as a trigger's at a turn's end or Compact now makes", () => {
    const entries = chain(reply(STARTED_AT), status, compaction(STARTED_AT + 2_000), status);
    expect(compactedSinceOnBranch(readerOver(entries), STARTED_AT)).toBe(true);
  });

  it("is no for a compaction older than the request, made before its turn's last reply", () => {
    const entries = chain(compaction(STARTED_AT - 60_000), reply(STARTED_AT - 30_000), reply(STARTED_AT));
    expect(compactedSinceOnBranch(readerOver(entries), STARTED_AT)).toBe(false);
  });

  it("walks past newer turns a heartbeat left to the request's reply", () => {
    const entries = chain(reply(STARTED_AT), reply(STARTED_AT + 30 * 60_000), status);
    expect(compactedSinceOnBranch(readerOver(entries), STARTED_AT)).toBe(false);
  });

  it("is unknown when the request's reply is not on the branch or lies past the walk", () => {
    expect(compactedSinceOnBranch(readerOver(chain(status, status)), STARTED_AT)).toBe("unknown");
    expect(compactedSinceOnBranch(readerOver(chain(reply(STARTED_AT), status, status, status)), STARTED_AT, 2)).toBe(
      "unknown",
    );
  });

  describe("on a real transcript", () => {
    let directory = "";
    let transcriptPath = "";

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "idle-transcript-"));
      transcriptPath = path.join(directory, "session.jsonl");
    });

    afterEach(() => {
      fs.rmSync(directory, { recursive: true, force: true });
    });

    function writeTurn(manager: SessionManager, at: number): string {
      manager.appendMessage({ role: "user", content: [{ type: "text", text: "question" }], timestamp: at - 1_000 });
      return manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-test",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: at,
      });
    }

    it("reads no compaction since the last reply, then the one appended after it", () => {
      const manager = SessionManager.open(transcriptPath);
      const replyId = writeTurn(manager, STARTED_AT);
      expect(readCompactedSinceRequest({ transcriptPath, startedAt: STARTED_AT })).toBe(false);
      manager.appendCompaction("summary", replyId, 100_000);
      expect(readCompactedSinceRequest({ transcriptPath, startedAt: STARTED_AT })).toBe(true);
    });

    it("is unknown for a transcript it cannot read", () => {
      expect(readCompactedSinceRequest({ transcriptPath: path.join(directory, "missing.jsonl"), startedAt: 1 })).toBe(
        "unknown",
      );
    });

    it("finds the reply at the leaf of a >7.3 MB tail in one small tail read (770d24dd shape)", () => {
      const manager = SessionManager.open(transcriptPath);
      const pad = "x".repeat(30 * 1024);
      for (let index = 0; index < 256; index += 1) {
        manager.appendMessage({
          role: "user",
          content: [{ type: "text", text: `${index}:${pad}` }],
          timestamp: STARTED_AT - (260 - index) * 1_000,
        });
      }
      writeTurn(manager, STARTED_AT);
      expect(fs.statSync(transcriptPath).size).toBeGreaterThan(7.3 * 1024 * 1024);

      const rchar = (): number | undefined => {
        try {
          const match = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
          return match ? Number(match[1]) : undefined;
        } catch {
          return undefined;
        }
      };

      const before = rchar();
      const result = readCompactedSinceRequest({ transcriptPath, startedAt: STARTED_AT });
      const after = rchar();

      expect(result).toBe(false);
      if (before !== undefined && after !== undefined) {
        const bytesRead = after - before;
        // First 4 KiB header read + 1 tail byte + 64 KiB tail window (~68 KiB), far below the 7.3 MB tail.
        expect(bytesRead).toBeLessThan(128 * 1024);
      }
    });

    it("finds the reply past 256 subsequent small entries without hitting the old 256-entry walk cap (d49d3ed0 shape)", () => {
      const manager = SessionManager.open(transcriptPath);
      const replyId = writeTurn(manager, STARTED_AT);
      for (let index = 0; index < 270; index += 1) {
        manager.appendMessage({
          role: "user",
          content: [{ type: "text", text: `followup-${index}` }],
          timestamp: STARTED_AT + (index + 1) * 1_000,
        });
      }
      expect(readCompactedSinceRequest({ transcriptPath, startedAt: STARTED_AT })).toBe(false);
      manager.appendCompaction("summary", replyId, 100_000);
      expect(readCompactedSinceRequest({ transcriptPath, startedAt: STARTED_AT })).toBe(true);
    });
  });
});

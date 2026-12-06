import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairSessionFileIfNeeded, resetSessionFileRepairWatermarkForTests } from "../agents/session-file-repair.js";
import { resetTranscriptPreCompactionMetadataForTests } from "../sessions/session-manager-tail.js";
import {
  onSessionTranscriptMutation,
  type SessionTranscriptMutation,
} from "../sessions/transcript-mutations.js";
import {
  planTailTranscriptAppend,
  resetSessionTranscriptSeqSeedCacheForTest,
} from "../sessions/transcript-seq.js";
import { appendTranscriptEntryByTail } from "../sessions/transcript-tail-append.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  resetSessionFileRepairWatermarkForTests();
  resetTranscriptPreCompactionMetadataForTests();
  resetSessionTranscriptSeqSeedCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function writeMultiMbTranscript(): Promise<{ file: string; entryCount: number; initialSize: number }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "p1-sysentry-warm-"));
  tempDirs.push(dir);
  const file = path.join(dir, "session.jsonl");
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-warm-no-rescan",
      timestamp: "2026-12-06T00:00:00.000Z",
      cwd: dir,
    }),
  ];
  let parentId: string | null = null;
  const entryCount = 2400;
  for (let i = 1; i <= entryCount; i += 1) {
    const id = i.toString(16).padStart(8, "0");
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        message: { role: i % 2 === 1 ? "user" : "assistant", content: "m".repeat(900), timestamp: i * 1000 },
      }),
    );
    parentId = id;
  }
  await fsp.writeFile(file, `${lines.join("\n")}\n`, "utf-8");
  const initialSize = (await fsp.stat(file)).size;
  expect(initialSize).toBeGreaterThan(2 * 1024 * 1024);
  return { file, entryCount, initialSize };
}

async function measureAsyncBytesRead(file: string, fn: () => Promise<void>): Promise<number> {
  let total = 0;
  const realOpen = fsp.open.bind(fsp);
  const spy = vi.spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof realOpen>) => {
    const handle = await realOpen(...args);
    if (path.resolve(String(args[0])) !== path.resolve(file)) {
      return handle;
    }
    const realRead = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
    handle.read = (async (...readArgs: unknown[]) => {
      const out = await realRead(...readArgs);
      total += out.bytesRead;
      return out;
    }) as typeof handle.read;
    return handle;
  }) as typeof fsp.open);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return total;
}

describe("unseeded system-entry appends preserve repair watermarks and avoid whole-file rescans", () => {
  it("emits unseeded_append without wiping the repair watermark so subsequent repair reads only appended bytes", async () => {
    const { file } = await writeMultiMbTranscript();
    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

    // Drop only the sequence seed (simulating seed eviction/race) while repair watermark is warm.
    resetSessionTranscriptSeqSeedCacheForTest();

    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((m) => {
      if (path.resolve(m.path) === path.resolve(file)) {
        mutations.push(m);
      }
    });
    try {
      const res = appendTranscriptEntryByTail({
        transcriptPath: file,
        message: { role: "user", content: "unseeded notice 1", timestamp: 9_000_000 },
      });
      expect(res?.seeded).toBe(false);
    } finally {
      unsubscribe();
    }

    expect(mutations.some((m) => m.kind === "invalidate" && m.reason === "unseeded_append")).toBe(true);
    // Sequence tracker must remain invalidated until explicitly re-seeded.
    expect(planTailTranscriptAppend(file)).toBeUndefined();

    // Next repair check must stay incremental over the single appended line (< 8 KB, never > 2 MB).
    const bytesRead = await measureAsyncBytesRead(file, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    });
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(8192);
  });

  it("interleaved unseeded append + prepareTranscriptForSystemEntryAppend re-seeds incrementally with exact messageSeq", async () => {
    const { file, entryCount } = await writeMultiMbTranscript();
    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });

    // Drop sequence seed, append unseeded, then prepare for the next system entry.
    resetSessionTranscriptSeqSeedCacheForTest();
    const unseeded = appendTranscriptEntryByTail({
      transcriptPath: file,
      message: { role: "user", content: "unseeded notice A", timestamp: 9_000_001 },
    });
    expect(unseeded?.seeded).toBe(false);

    const warmBytesRead = await measureAsyncBytesRead(file, async () => {
      await prepareTranscriptForSystemEntryAppend(file);
    });
    expect(warmBytesRead).toBeGreaterThan(0);
    expect(warmBytesRead).toBeLessThan(8192);

    // Sequence seed must now be live and exact: next append carries messageSeq = entryCount + 2.
    const seeded = appendTranscriptEntryByTail({
      transcriptPath: file,
      message: { role: "user", content: "seeded notice B", timestamp: 9_000_002 },
    });
    expect(seeded?.seeded).toBe(true);
    expect(seeded?.messageSeq).toBe(entryCount + 2);
  });

  it("coalesces concurrent prepareTranscriptForSystemEntryAppend calls into one cold scan and warms the repair watermark", async () => {
    const { file, initialSize } = await writeMultiMbTranscript();
    resetSessionFileRepairWatermarkForTests();
    resetSessionTranscriptSeqSeedCacheForTest();

    const concurrentBytes = await measureAsyncBytesRead(file, async () => {
      await Promise.all([
        prepareTranscriptForSystemEntryAppend(file),
        prepareTranscriptForSystemEntryAppend(file),
        prepareTranscriptForSystemEntryAppend(file),
      ]);
    });
    // One scan (~initialSize), NOT 3 * initialSize.
    expect(concurrentBytes).toBeLessThan(Math.floor(initialSize * 1.25));

    // Repair watermark must already be warm from that single scan -> 0 bytes read next!
    const followUpRepairBytes = await measureAsyncBytesRead(file, async () => {
      expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
    });
    expect(followUpRepairBytes).toBe(0);
  });
});

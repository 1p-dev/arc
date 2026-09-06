import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { resetSessionTranscriptSeqSeedCacheForTest } from "../sessions/transcript-seq.js";
import { appendSystemEntryToTranscript } from "./system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

/**
 * The 0.3.194 block, at the tenant's shape.
 *
 * One resource-pressure notice on the operator's main session cost 9016 ms cold
 * and 1696 ms warm inside a single macrotask, because `appendSystemEntry` opens
 * a `SessionManager` and pi's constructor parses the WHOLE transcript
 * synchronously (`loadEntriesFromFile`), and the sequence tracker then reads and
 * parses it a second time to seed its raw sequence. The 194 lane paid the READ
 * asynchronously; the two parses stayed on the loop.
 *
 * The measure is the one production uses (`infra/event-loop-monitor.ts`): a
 * `setInterval` cannot fire while the loop is blocked, so the gap between its
 * ticks beyond the interval IS the block.
 *
 * The notices reach this through `appendSystemEntryInSessionLane`, whose two
 * steps are `prepareTranscriptForSystemEntryAppend` and then the writer, so both
 * are measured together: moving work from one to the other would prove nothing.
 */

const MB = 1024 * 1024;
/** The tenant's main transcript was modelled at ~60 MB; 48 MB is the 194 lane's fixture. */
const TRANSCRIPT_BYTES = 48 * MB;

function startLoopLagProbe(checkMs = 10): { worst: () => number; ticks: () => number; stop: () => void } {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return { worst: () => worst, ticks: () => ticks, stop: () => clearInterval(handle) };
}

/** Wait on real timers without occupying the loop, so the probe can tick. */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hexId(index: number): string {
  return index.toString(16).padStart(8, "0");
}

/** Pi's short entry ids; the tail writer uses pi's own long fallback instead. */
const PI_SHORT_ID = /^[0-9a-f]{8}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A real pi session file: a v3 header, then a chained parentId tree with both
 * roles present, so `SessionManager.open` treats it exactly as it treats the
 * tenant's -- flushed, assistant-bearing, no migration.
 */
function writeTranscript(
  file: string,
  targetBytes: number,
  options?: { version?: number },
): { entryCount: number; lastEntryId: string } {
  const handle = fs.openSync(file, "w");
  let written = 0;
  let entryCount = 0;
  let lastEntryId = "";
  try {
    const header = `${JSON.stringify({
      type: "session",
      version: options?.version ?? 3,
      id: "00000000-0000-4000-8000-000000000000",
      timestamp: new Date(0).toISOString(),
      cwd: path.dirname(file),
    })}\n`;
    fs.writeSync(handle, header);
    written += Buffer.byteLength(header);

    let parentId: string | null = null;
    let block = "";
    while (written < targetBytes) {
      entryCount += 1;
      const id = hexId(entryCount);
      const line = `${JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(entryCount * 1000).toISOString(),
        message: {
          role: entryCount % 2 === 0 ? "assistant" : "user",
          content: [{ type: "text", text: "x".repeat(880) }],
        },
      })}\n`;
      parentId = id;
      lastEntryId = id;
      block += line;
      written += Buffer.byteLength(line);
      if (block.length > 4 * MB) {
        fs.writeSync(handle, block);
        block = "";
      }
    }
    if (block) {
      fs.writeSync(handle, block);
    }
  } finally {
    fs.closeSync(handle);
  }
  return { entryCount, lastEntryId };
}

describe("appendSystemEntryToTranscript on a large transcript", () => {
  let root: string;
  let source: string;
  let fixture: { entryCount: number; lastEntryId: string };
  let updates: SessionTranscriptUpdate[];
  let unsubscribe: () => void;

  beforeEach(() => {
    // tmpfs when the box has it: the fixture is written and re-copied per case,
    // and 48 MB of that on the disk dominates the measurement it is here to make.
    const base = fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
    root = fs.mkdtempSync(path.join(base, "system-entry-block-"));
    source = path.join(root, "source.jsonl");
    fixture = writeTranscript(source, TRANSCRIPT_BYTES);
    resetSessionTranscriptSeqSeedCacheForTest();
    updates = [];
    unsubscribe = onSessionTranscriptUpdate((update) => {
      updates.push(update);
    });
  });

  afterEach(() => {
    unsubscribe();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  /** A path this process has never written to: no seed cache, no mutation state. */
  function freshCopy(name: string, from = source): string {
    const target = path.join(root, name);
    fs.copyFileSync(from, target);
    return target;
  }

  function notice(file: string, text: string, idempotencyKey?: string) {
    return appendSystemEntryToTranscript({
      transcriptPath: file,
      type: "resource-pressure",
      text,
      severity: "warn",
      rollupKey: "resource-pressure",
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  it("appends one notice without blocking the event loop, cold and warm", async () => {
    const file = freshCopy("cold.jsonl");

    // Cold: nothing about this file is known to the process, which is the state
    // the first notice after a restart finds.
    const coldProbe = startLoopLagProbe();
    await idle(60);
    await prepareTranscriptForSystemEntryAppend(file);
    const cold = notice(file, "memory pressure ok -> elevated", "resource-pressure:1:notify:elevated");
    await idle(60);
    coldProbe.stop();

    // Warm: the second notice of the same tick, 1.7 s apart on the tenant.
    const warmProbe = startLoopLagProbe();
    await idle(60);
    await prepareTranscriptForSystemEntryAppend(file);
    const warm = notice(file, "posture normal -> conserve", "resource-governor:2:conserve");
    await idle(60);
    warmProbe.stop();

    // eslint-disable-next-line no-console
    console.log(
      `[append-block] cold worst=${coldProbe.worst()}ms ticks=${coldProbe.ticks()} warm worst=${warmProbe.worst()}ms ticks=${warmProbe.ticks()}`,
    );

    expect(cold.ok).toBe(true);
    expect(warm.ok).toBe(true);
    // Both notices went through the bounded tail writer, not SessionManager.
    expect(cold.messageId).toMatch(UUID);
    expect(warm.messageId).toMatch(UUID);
    expect(coldProbe.worst()).toBeLessThan(50);
    expect(warmProbe.worst()).toBeLessThan(50);
  }, 120_000);

  it("keeps the parent chain, the file and a later full load intact", async () => {
    const file = freshCopy("chain.jsonl");
    const sourceBytes = fs.readFileSync(source);
    await prepareTranscriptForSystemEntryAppend(file);

    const first = notice(file, "first notice");
    const second = notice(file, "second notice");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.messageId).toMatch(UUID);

    const raw = fs.readFileSync(file);
    // Nothing before the append was touched: the file grew, byte for byte.
    expect(raw.subarray(0, sourceBytes.length).equals(sourceBytes)).toBe(true);

    const lines = raw.toString("utf8").trimEnd().split("\n");
    const firstEntry = JSON.parse(lines[lines.length - 2]) as { id: string; parentId: string; type: string };
    const secondEntry = JSON.parse(lines[lines.length - 1]) as { id: string; parentId: string; type: string };
    expect(firstEntry.type).toBe("message");
    expect(firstEntry.id).toBe(first.messageId);
    expect(firstEntry.parentId).toBe(fixture.lastEntryId);
    expect(secondEntry.id).toBe(second.messageId);
    expect(secondEntry.parentId).toBe(first.messageId);

    // The reader every consumer actually uses agrees: the notices are the leaf
    // path's last two entries, and no earlier entry was lost.
    const manager = SessionManager.open(file);
    expect(manager.getEntries().length).toBe(fixture.entryCount + 2);
    expect(manager.getLeafId()).toBe(second.messageId);
    const branch = manager.getBranch().map((entry) => entry.id);
    expect(branch.length).toBe(fixture.entryCount + 2);
    expect(branch[branch.length - 2]).toBe(first.messageId);
    expect(branch[branch.length - 1]).toBe(second.messageId);

    const stored = manager.getEntry(second.messageId ?? "") as
      | { message?: { role?: string; openclawSystem?: { type?: string }; provenance?: { kind?: string } } }
      | undefined;
    expect(stored?.message?.role).toBe("user");
    expect(stored?.message?.openclawSystem?.type).toBe("resource-pressure");
    expect(stored?.message?.provenance?.kind).toBe("internal_system");

    // The live push keeps its sequence: 48001 entries in, then 48002.
    const pushed = updates.filter(
      (update) => update.messageId === first.messageId || update.messageId === second.messageId,
    );
    expect(pushed.length).toBe(2);
    expect(pushed[0]?.messageSeq).toBe(fixture.entryCount + 1);
    expect(pushed[1]?.messageSeq).toBe(fixture.entryCount + 2);
  }, 120_000);

  it("falls back to SessionManager when the transcript is not tail-appendable", async () => {
    // A v1 session: pi migrates it and rewrites the whole file, so a bounded
    // append would be wrong. Nothing that works today may stop working.
    const legacy = path.join(root, "legacy-source.jsonl");
    const legacyFixture = writeTranscript(legacy, 2 * MB, { version: 1 });
    const file = freshCopy("legacy.jsonl", legacy);
    await prepareTranscriptForSystemEntryAppend(file);

    const result = notice(file, "legacy notice");
    expect(result.ok).toBe(true);
    expect(result.messageId).toMatch(PI_SHORT_ID);

    const manager = SessionManager.open(file);
    expect(manager.getLeafId()).toBe(result.messageId);
    expect(manager.getEntries().length).toBe(legacyFixture.entryCount + 1);
    expect(manager.getHeader()?.version).toBe(3);
  }, 120_000);

  it("appends through SessionManager when the sequence seed is cold", () => {
    // The synchronous callers (an abort, a voice notice) have no chance to seed
    // asynchronously. They keep today's path, exactly once per transcript, and
    // it leaves the seed warm for the next one.
    const file = freshCopy("sync.jsonl");
    const first = notice(file, "sync notice");
    expect(first.ok).toBe(true);
    expect(first.messageId).toMatch(PI_SHORT_ID);

    const second = notice(file, "second sync notice");
    expect(second.ok).toBe(true);
    expect(second.messageId).toMatch(UUID);

    const manager = SessionManager.open(file);
    expect(manager.getLeafId()).toBe(second.messageId);
    expect(manager.getEntry(second.messageId ?? "")?.parentId).toBe(first.messageId);
  }, 120_000);
});

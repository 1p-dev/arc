import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * What the per-turn transcript writers read, on a transcript the size of a real
 * chat -- and whether they still answer what they answered before.
 *
 * WHY THIS FILE EXISTS. Six whole-transcript reads stood on the per-turn path,
 * marked KNOWN by `scripts/check-turn-path-whole-reads.mjs` and counted against
 * a budget of six. The guard refuses the SHAPE statically. It cannot say what a
 * writer costs on a 10 MB file, and it cannot say the bounded replacement
 * answers the same question -- which is the half that matters, because a
 * cheaper writer that places an entry on the wrong parent, or misses an
 * idempotency key, or allocates a turn number twice, is a worse outcome than the
 * block it replaced.
 *
 * SO BOTH HALVES ARE HERE.
 *
 *   THE COST is read from the kernel: `/proc/self/io`'s `rchar` counts every
 *   read this process makes, including the ones pi makes inside the dependency,
 *   which no wrapper around our own `fs` could see. The page cache is warmed
 *   first, so what is measured is the read the writer asks for and not a cold
 *   disk. Linux only; the byte cases skip elsewhere, as
 *   `system-entry-append-block.test.ts` and `turn-path-scan-budget.e2e.test.ts`
 *   already do.
 *
 *   THE ANSWER is compared against the implementation each site had BEFORE the
 *   change, kept below under a `legacy` name for exactly this purpose: the same
 *   fixture, the same call, and the parent, the stamp and the payload compared
 *   field by field. The two legitimate differences are stated rather than
 *   tolerated silently -- the entry id (pi's 8 hex characters against the tail
 *   writer's UUID, which every system-entry append has produced since ab2a95ea5)
 *   and the entry timestamp (wall clock, stamped at write).
 *
 * THE CONTROL IS NOT OPTIONAL. "It read almost nothing" is also what a dead
 * byte counter reports, so every byte case measures the forbidden read on the
 * same file in the same case and requires the counter to have seen it.
 */

const MB = 1024 * 1024;

/** The brief's fixture: 5,000 messages, about 10 MB. */
const MESSAGE_COUNT = 5000;
const MESSAGE_PAD_BYTES = 2000;

/**
 * The state directory is set before the first runtime import: the session db and
 * the transcript directory resolve through `canon/paths.ts` at module load, and
 * a temp home written afterwards is read by nobody. Nothing below is a literal
 * path.
 */
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "turn-path-bytes-"));
const previousEnv = { HOME: process.env.HOME, EASY_STATE_DIR: process.env.EASY_STATE_DIR };
process.env.HOME = tempHome;
process.env.EASY_STATE_DIR = path.join(tempHome, ".openclaw");
fs.mkdirSync(process.env.EASY_STATE_DIR, { recursive: true });

const { appendInjectedAssistantMessageToTranscript, appendInjectedUserMessageToTranscript } =
  await import("../gateway/server-methods/chat-transcript-inject.js");
const { appendAssistantMessageToSessionTranscript } = await import("../config/sessions/transcript.js");
const { clearSessionStoreCacheForTest } = await import("../config/sessions.js");
const { findIdempotentEntryInTranscriptTail } = await import("./transcript-idempotency.js");
const { readTranscriptTailBranch } = await import("./transcript-tail-branch.js");
const { stampExternalUserMessageTurn, TURN_TAIL_ENTRY_LIMIT } = await import("./turn-stamping.js");
const { openSessionManagerOffLoop } = await import("./session-manager-open.js");
const { installSessionTranscriptSeqTracker } = await import("./transcript-seq.js");
const { rewriteTranscriptEntriesInSessionManager } = await import("../agents/pi-embedded-runner/transcript-rewrite.js");
const { CURRENT_SESSION_VERSION } = await import("@earendil-works/pi-coding-agent/core/session-manager");

const SESSION_ID = "9b1f0c22-0000-4000-8000-0000000b17e5";
const sessionsDir = path.join(tempHome, "agents", "main", "sessions");
const storePath = path.join(sessionsDir, "sessions.json");

/** Vitest swallows `console.log` by default; a direct write to fd 1 survives it,
 *  which is how `system-entry-append-block.test.ts` reports its numbers too. */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

/** Bytes this process has read, from the kernel. `undefined` off Linux. */
function charsRead(): number | undefined {
  try {
    const match = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

const bytesAvailable = charsRead() !== undefined;

/**
 * The 10 MB fixture, written once. A single chain, because the walk this change
 * bounds is a walk up the chain: a fixture of siblings would let a reader that
 * only ever looked at the last entry pass every case here.
 */
function seedTranscript(file: string, keyedEntryDepths: Map<number, string> = new Map()): string[] {
  const ids: string[] = [];
  const lines = [
    JSON.stringify({
      type: "session",
      id: SESSION_ID,
      version: CURRENT_SESSION_VERSION,
      cwd: tempHome,
      timestamp: new Date().toISOString(),
    }),
  ];
  let parentId: string | null = null;
  for (let index = 0; index < MESSAGE_COUNT; index += 1) {
    const id = `seed-${index}`;
    ids.push(id);
    // Depth is measured back from the leaf, which is how the walk limit reads.
    const idempotencyKey = keyedEntryDepths.get(MESSAGE_COUNT - 1 - index);
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date().toISOString(),
        message: {
          role: index % 2 === 0 ? "user" : "assistant",
          content: `entry ${index} `.padEnd(MESSAGE_PAD_BYTES, "x"),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(index % 2 === 0 ? { openclawTurn: Math.floor(index / 2) + 1 } : {}),
        },
      }),
    );
    parentId = id;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return ids;
}

function transcriptPathFor(name: string): string {
  return path.join(sessionsDir, `${name}.jsonl`);
}

function lastEntry(file: string): Record<string, unknown> {
  const lines = fs.readFileSync(file, "utf-8").trimEnd().split("\n");
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}

/** Every field an entry carries except the two that are allowed to differ. */
function comparableEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, timestamp: _timestamp, ...rest } = entry;
  return rest;
}

/** The forbidden read, on the same file in the same case: a control for the
 *  counter, because "it read nothing" is also what a dead counter says. */
function controlWholeFileRead(file: string): number {
  const before = charsRead() ?? 0;
  const raw = fs.readFileSync(file, "utf-8");
  let lines = 0;
  for (const line of raw.split("\n")) {
    if (line.trim()) {
      lines += 1;
    }
  }
  expect(lines).toBeGreaterThan(MESSAGE_COUNT - 1);
  return (charsRead() ?? 0) - before;
}

/** Warm the page cache AND the sequence seed, then measure one call. The warm
 *  call is the same writer, so it leaves the cache in the state a second append
 *  on a live session finds. */
function measure(warm: () => void, once: () => void): number {
  warm();
  const before = charsRead() ?? 0;
  once();
  return (charsRead() ?? 0) - before;
}

/**
 * One append through the real writer, to seed the sequence cache.
 *
 * A transcript nothing has seeded has no raw sequence this process can prove,
 * and the raw sequence is a count from the start of the file, so the writers on
 * the broadcast path take the whole-file route for it (and seed the cache on
 * the way through). That route is correct but it is not the one under test
 * here, so every case that means to exercise the BOUNDED path primes first --
 * an assistant entry, which carries no turn stamp and so leaves the turn floor
 * where the fixture put it.
 */
function primeSequenceSeed(...files: string[]): void {
  for (const file of files) {
    const primed = appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "prime" });
    expect(primed.ok).toBe(true);
  }
}

// ---------------------------------------------------------------------------
// The pre-change implementations, kept under `legacy` names so the bounded
// replacements can be compared against what they replaced rather than against a
// description of it. Each is the code that stood at the site named above it.
// ---------------------------------------------------------------------------

/** `chat-transcript-inject.ts:120`, before: pi's whole-file open, then append. */
function legacyInjectAssistant(transcriptPath: string, messageBody: Record<string, unknown>): string {
  const sessionManager = SessionManager.open(transcriptPath);
  installSessionTranscriptSeqTracker(sessionManager);
  return sessionManager.appendMessage(messageBody as unknown as Parameters<SessionManager["appendMessage"]>[0]);
}

/** `chat-transcript-inject.ts:261`, before: whole-file open, stamp, append. */
function legacyInjectUser(
  transcriptPath: string,
  sessionKey: string,
  messageBody: Record<string, unknown>,
): { messageId: string; stamped: Record<string, unknown> } {
  const sessionManager = SessionManager.open(transcriptPath);
  installSessionTranscriptSeqTracker(sessionManager);
  const stamped = stampExternalUserMessageTurn({
    sessionManager,
    sessionKey,
    message: messageBody as never,
  }) as unknown as Record<string, unknown>;
  const messageId = sessionManager.appendMessage(stamped as unknown as Parameters<SessionManager["appendMessage"]>[0]);
  return { messageId, stamped };
}

/** `config/sessions/transcript.ts:252`, before: whole file, split, parse each. */
function legacyIdempotencyScan(transcriptPath: string, idempotencyKey: string): string | undefined {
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
  return undefined;
}

beforeAll(() => {
  fs.mkdirSync(sessionsDir, { recursive: true });
});

afterAll(() => {
  process.env.HOME = previousEnv.HOME;
  if (previousEnv.EASY_STATE_DIR === undefined) {
    delete process.env.EASY_STATE_DIR;
  } else {
    process.env.EASY_STATE_DIR = previousEnv.EASY_STATE_DIR;
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
});

describe("per-turn transcript writers on a 10 MB transcript", () => {
  it("seeds a transcript of the stated size", () => {
    const file = transcriptPathFor("size-check");
    seedTranscript(file);
    const size = fs.statSync(file).size;
    expect(size).toBeGreaterThan(9 * MB);
    expect(size).toBeLessThan(14 * MB);
  });

  it("injects an assistant entry on the right parent, reading the ends of the file", () => {
    const bounded = transcriptPathFor("inject-assistant-bounded");
    const legacy = transcriptPathFor("inject-assistant-legacy");
    seedTranscript(bounded);
    seedTranscript(legacy);
    primeSequenceSeed(bounded, legacy);
    const leafId = String(lastEntry(bounded).id);
    expect(String(lastEntry(legacy).id)).not.toBe(leafId); // ids differ, shape does not

    const result = appendInjectedAssistantMessageToTranscript({
      transcriptPath: bounded,
      message: "injected",
      label: "system",
      now: 1_700_000_000_000,
    });
    expect(result.ok).toBe(true);
    expect(result.tailFallbackReason).toBeUndefined();

    legacyInjectAssistant(legacy, {
      ...(result.message as Record<string, unknown>),
    });

    const boundedEntry = lastEntry(bounded);
    const legacyEntry = lastEntry(legacy);
    // The parent chain is the thing a raw append would break, and it is the
    // reason this writer could not simply be a `appendFileSync`. Each arm hangs
    // its entry from its OWN leaf, which the prime above made different ids of
    // the same position.
    expect(boundedEntry.parentId).toBe(leafId);
    expect(legacyEntry.parentId).toBe(
      String(JSON.parse(fs.readFileSync(legacy, "utf-8").trimEnd().split("\n").at(-2) ?? "{}").id),
    );
    // Byte for byte, minus the id, the wall-clock stamp and the parent (each
    // arm's own leaf).
    const { parentId: _b, ...boundedRest } = comparableEntry(boundedEntry);
    const { parentId: _l, ...legacyRest } = comparableEntry(legacyEntry);
    expect(JSON.stringify(boundedRest)).toBe(JSON.stringify(legacyRest));
  });

  it.runIf(bytesAvailable)("reads a bounded window for an assistant inject, not the file", () => {
    const file = transcriptPathFor("inject-assistant-bytes");
    seedTranscript(file);
    const fileSize = fs.statSync(file).size;

    const bytes = measure(
      () => {
        appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "warm" });
      },
      () => {
        const result = appendInjectedAssistantMessageToTranscript({ transcriptPath: file, message: "measured" });
        expect(result.ok).toBe(true);
        expect(result.tailFallbackReason).toBeUndefined();
      },
    );

    const controlBytes = controlWholeFileRead(file);
    expect(controlBytes).toBeGreaterThan(fileSize * 0.9);
    // The bound that matters: a constant, not the chat. The writer's own
    // windows are the 64 KB header scan and the 128 KB tail scan of
    // `transcript-tail-append.ts`.
    report(`[turn-path-bytes] inject-assistant read=${bytes}B control read=${controlBytes}B fixture=${fileSize}B`);
    expect(bytes).toBeLessThan(512 * 1024);
    expect(bytes).toBeLessThan(controlBytes / 10);
  });

  it("stamps a keyed user inject exactly as the whole-file manager did", () => {
    clearSessionStoreCacheForTest();
    const bounded = transcriptPathFor("inject-user-bounded");
    const legacy = transcriptPathFor("inject-user-legacy");
    seedTranscript(bounded);
    seedTranscript(legacy);
    // An assistant entry each: it seeds the sequence cache so the keyed inject
    // below takes the bounded path, and carries no turn stamp so the floor the
    // fixture set is untouched.
    primeSequenceSeed(bounded, legacy);
    const leafId = String(lastEntry(bounded).id);

    // Both arms allocate from the same latch, so the second call gets the next
    // number. Read the stamps rather than the absolute values: what has to
    // match is that the bounded reader saw the same turn floor as the manager.
    const boundedResult = appendInjectedUserMessageToTranscript({
      transcriptPath: bounded,
      sessionKey: "agent:main:main",
      message: "hello",
      now: 1_700_000_000_000,
    });
    expect(boundedResult.ok).toBe(true);
    expect(boundedResult.tailFallbackReason).toBeUndefined();

    const boundedStamp = (boundedResult.message as Record<string, unknown>).openclawTurn;
    // The floor the tail scan found is the highest stamp near the leaf; the
    // fixture's last user entry carries it.
    const expectedFloor = Math.floor((MESSAGE_COUNT - 2) / 2) + 1;
    expect(boundedStamp).toBe(expectedFloor + 1);

    const boundedEntry = lastEntry(bounded);
    expect(boundedEntry.parentId).toBe(leafId);

    // The same inject, through the implementation this site had before the
    // change: pi's whole-file open, the stamp off that manager, the append
    // through it. Different session key, so it allocates from its own latch
    // row and the two arms cannot borrow each other's number -- what has to
    // match is the turn FLOOR each one read out of the transcript, and then the
    // entry they wrote.
    const legacyWrite = legacyInjectUser(legacy, "agent:main:other", {
      role: "user",
      content: "hello",
      timestamp: 1_700_000_000_000,
    });
    expect(legacyWrite.stamped.openclawTurn).toBe(expectedFloor + 1);

    const legacyEntry = lastEntry(legacy);
    // Byte for byte, minus the entry id, the wall-clock stamp and the parent
    // (each arm's own leaf): the payload the bounded path wrote is the payload
    // the whole-file path wrote, turn stamp included.
    const { parentId: _b2, ...boundedRest } = comparableEntry(boundedEntry);
    const { parentId: _l2, ...legacyRest } = comparableEntry(legacyEntry);
    expect(JSON.stringify(boundedRest)).toBe(JSON.stringify(legacyRest));
  });

  it("dedupes a keyed inject exactly where the whole-file walk did, and not past it", () => {
    clearSessionStoreCacheForTest();
    // One key well inside the 256-hop walk, one just outside it. Both readers
    // must draw the line in the same place, or a retried send becomes a second
    // turn on one path and not on the other.
    const inside = "idem-inside";
    const outside = "idem-outside";
    const file = transcriptPathFor("inject-user-dedupe");
    seedTranscript(
      file,
      new Map([
        [10, inside],
        [TURN_TAIL_ENTRY_LIMIT + 50, outside],
      ]),
    );

    const branch = readTranscriptTailBranch({ transcriptPath: file, maxEntries: TURN_TAIL_ENTRY_LIMIT });
    expect("reader" in branch).toBe(true);
    const manager = SessionManager.open(file);

    for (const [key, expectedSeen] of [
      [inside, true],
      [outside, false],
      ["never-written", false],
    ] as const) {
      const viaBounded = stampExternalUserMessageTurn({
        sessionManager: "reader" in branch ? branch.reader : manager,
        sessionKey: "agent:main:dedupe",
        message: { role: "user", content: "retry", idempotencyKey: key } as never,
      }) as unknown as Record<string, unknown>;
      const viaWholeFile = stampExternalUserMessageTurn({
        sessionManager: manager,
        sessionKey: "agent:main:dedupe",
        message: { role: "user", content: "retry", idempotencyKey: key } as never,
      }) as unknown as Record<string, unknown>;
      // `undefined` here is the walk saying "already seen, do not allocate".
      expect(viaBounded.openclawTurn === undefined, `${key} via bounded`).toBe(expectedSeen);
      expect(viaWholeFile.openclawTurn === undefined, `${key} via whole file`).toBe(expectedSeen);
    }
  });

  it.runIf(bytesAvailable)("reads a bounded window for a keyed user inject, not the file", () => {
    clearSessionStoreCacheForTest();
    const file = transcriptPathFor("inject-user-bytes");
    seedTranscript(file);
    const fileSize = fs.statSync(file).size;

    const bytes = measure(
      () => {
        appendInjectedUserMessageToTranscript({
          transcriptPath: file,
          sessionKey: "agent:main:bytes",
          message: "warm",
        });
      },
      () => {
        const result = appendInjectedUserMessageToTranscript({
          transcriptPath: file,
          sessionKey: "agent:main:bytes",
          message: "measured",
        });
        expect(result.ok).toBe(true);
        expect(result.tailFallbackReason).toBeUndefined();
      },
    );

    const controlBytes = controlWholeFileRead(file);
    expect(controlBytes).toBeGreaterThan(fileSize * 0.9);
    // The stamp's 256-hop window dominates: at this fixture's 2 KB an entry
    // that is roughly 512 KB, so the window grows once past its 64 KB start.
    // Bounded by the walk limit and the entry size, and by nothing about the
    // length of the chat.
    report(`[turn-path-bytes] inject-user-keyed read=${bytes}B control read=${controlBytes}B fixture=${fileSize}B`);
    expect(bytes).toBeLessThan(2 * MB);
    expect(bytes).toBeLessThan(controlBytes / 4);
  });

  it.runIf(bytesAvailable)("answers the delivery mirror's idempotency question from the tail", async () => {
    const file = transcriptPathFor("mirror-idempotency");
    seedTranscript(file, new Map([[3, "mirror-key"]]));
    const fileSize = fs.statSync(file).size;

    await findIdempotentEntryInTranscriptTail(file, "mirror-key"); // warm
    const before = charsRead() ?? 0;
    const match = await findIdempotentEntryInTranscriptTail(file, "mirror-key");
    const bytes = (charsRead() ?? 0) - before;

    expect(match?.entryId).toBe(legacyIdempotencyScan(file, "mirror-key"));
    const controlBytes = controlWholeFileRead(file);
    expect(controlBytes).toBeGreaterThan(fileSize * 0.9);
    // One megabyte: IDEMPOTENCY_TAIL_BYTES, the window `gateway/system-entry.ts`
    // already used and this now shares with it.
    report(`[turn-path-bytes] mirror-idempotency read=${bytes}B control read=${controlBytes}B fixture=${fileSize}B`);
    expect(bytes).toBeLessThan(1.2 * MB);
    expect(bytes).toBeLessThan(controlBytes / 5);
  });

  it("mirrors an outbound delivery onto the leaf, and dedupes a repeat", async () => {
    clearSessionStoreCacheForTest();
    const sessionKey = "mirror-session";
    fs.writeFileSync(
      storePath,
      JSON.stringify({ [sessionKey]: { sessionId: SESSION_ID, chatType: "direct", channel: "discord" } }),
      "utf-8",
    );
    const file = path.join(sessionsDir, `${SESSION_ID}.jsonl`);
    const ids = seedTranscript(file);
    const leafId = ids[ids.length - 1];

    const first = await appendAssistantMessageToSessionTranscript({
      sessionKey,
      text: "mirrored reply",
      idempotencyKey: "mirror-once",
      storePath,
    });
    expect(first.ok).toBe(true);
    const entry = lastEntry(file);
    expect(entry.parentId).toBe(leafId);
    expect((entry.message as Record<string, unknown>).model).toBe("delivery-mirror");
    const lineCountAfterFirst = fs.readFileSync(file, "utf-8").trimEnd().split("\n").length;

    // The same send again: the idempotency window has to find the entry that was
    // just written, and return its id rather than append a second copy.
    const second = await appendAssistantMessageToSessionTranscript({
      sessionKey,
      text: "mirrored reply",
      idempotencyKey: "mirror-once",
      storePath,
    });
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.messageId).toBe(first.messageId);
    }
    expect(fs.readFileSync(file, "utf-8").trimEnd().split("\n").length).toBe(lineCountAfterFirst);
  });

  it("loads the whole branch off the loop for the two rewrite sites, with the same result", async () => {
    // The truncation and the rewrite genuinely need every entry on the branch:
    // they re-append the suffix from the first replaced one. Their bytes are the
    // file's by definition, and what changed is that the read and the parse
    // arrive as 1 MB slices instead of one indivisible macrotask. So what is
    // asserted here is the manager, not a byte count: the off-loop loader has to
    // produce the same entries as the synchronous open it replaced, or every
    // rewrite built on it is wrong.
    const file = transcriptPathFor("rewrite-parity");
    const ids = seedTranscript(file);

    const opened = await openSessionManagerOffLoop(file, "test:session-load");
    expect(opened.path).toBe("preloaded");

    const wholeFile = SessionManager.open(file);
    const offLoopBranch = opened.manager.getBranch();
    const wholeFileBranch = wholeFile.getBranch();
    expect(offLoopBranch.length).toBe(wholeFileBranch.length);
    expect(offLoopBranch.map((entry) => entry.id)).toEqual(wholeFileBranch.map((entry) => entry.id));

    // And a rewrite driven through each one lands on the same entries.
    const target = ids[ids.length - 3] ?? "";
    const replacement = { role: "user" as const, content: "rewritten" };
    const viaOffLoop = rewriteTranscriptEntriesInSessionManager({
      sessionManager: opened.manager,
      replacements: [{ entryId: target, message: replacement as never }],
    });
    const viaWholeFile = rewriteTranscriptEntriesInSessionManager({
      sessionManager: wholeFile,
      replacements: [{ entryId: target, message: replacement as never }],
    });
    expect(viaOffLoop.changed).toBe(viaWholeFile.changed);
    expect(viaOffLoop.rewrittenEntries).toBe(viaWholeFile.rewrittenEntries);
    expect(viaOffLoop.bytesFreed).toBe(viaWholeFile.bytesFreed);
  });
});

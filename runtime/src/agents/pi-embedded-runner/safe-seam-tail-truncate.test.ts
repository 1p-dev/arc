import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migration as uiInstancesMigration } from "../../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { openSessionManagerOffLoop } from "../../sessions/session-manager-open.js";
import {
  isTailLoadedSessionManager,
  resetTranscriptPreCompactionMetadataForTests,
} from "../../sessions/session-manager-tail.js";
import { resetSessionTranscriptSeqSeedCacheForTest } from "../../sessions/transcript-seq.js";
import { createUiInstancesStore } from "../../ui-cards/store.js";
import { ensureUiCardsTranscriptWatch } from "../../ui-cards/watch.js";
import { PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE } from "../compaction-scheduler.js";
import { repairSessionFileIfNeeded, resetSessionFileRepairWatermarkForTests } from "../session-file-repair.js";
import {
  capturePlayerOneCompactionSafeSeamSnapshot,
  removePlayerOneCompactionSafeSeamSyntheticTail,
} from "./run/attempt.thread-helpers.js";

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

function createCompactedFixture(): { dir: string; file: string; prefixBytes: Buffer } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-safe-seam-truncate-"));
  tempDirs.push(dir);
  const file = path.join(dir, "session.jsonl");
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: "sess-safe-seam-1",
      timestamp: "2026-12-06T00:00:00.000Z",
      cwd: dir,
    }),
  );
  let parentId: string | null = null;
  for (let i = 1; i <= 40; i += 1) {
    const id = i.toString(16).padStart(8, "0");
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        message: {
          role: i % 2 === 1 ? "user" : "assistant",
          content:
            i % 2 === 1
              ? `pre-compaction user turn ${i} ${"u".repeat(400)}`
              : [{ type: "text", text: `pre-compaction assistant turn ${i} ${"a".repeat(400)}` }],
          timestamp: 1_700_000_000_000 + i * 1000,
        },
      }),
    );
    parentId = id;
  }
  const firstKeptId = (39).toString(16).padStart(8, "0");
  const compactionId = "c0000001";
  lines.push(
    JSON.stringify({
      type: "compaction",
      id: compactionId,
      parentId,
      timestamp: "2026-12-06T00:05:00.000Z",
      summary: "compacted summary",
      firstKeptEntryId: firstKeptId,
      tokensBefore: 100_000,
    }),
  );
  parentId = compactionId;
  const postUserId = "a0000001";
  lines.push(
    JSON.stringify({
      type: "message",
      id: postUserId,
      parentId,
      timestamp: "2026-12-06T00:06:00.000Z",
      message: { role: "user", content: "continue after compaction", timestamp: 1_700_001_000_000 },
    }),
  );
  const postAssistantId = "a0000002";
  lines.push(
    JSON.stringify({
      type: "message",
      id: postAssistantId,
      parentId: postUserId,
      timestamp: "2026-12-06T00:06:05.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "continuing cleanly" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        stopReason: "stop",
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp: 1_700_001_005_000,
      },
    }),
  );
  const prefixText = `${lines.slice(0, 39).join("\n")}\n`;
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
  return { dir, file, prefixBytes: Buffer.from(prefixText, "utf-8") };
}

function buildSyntheticPauseAssistant() {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    stopReason: "error" as const,
    errorMessage: PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 20_000,
  };
}

async function openTailAndAppendSynthetic(file: string) {
  const originalBytes = fs.readFileSync(file);
  await repairSessionFileIfNeeded({ sessionFile: file });
  const opened = await openSessionManagerOffLoop(file, "turn:session-load", { preferCompactedTail: true });
  expect(opened.path).toBe("tail");
  expect(isTailLoadedSessionManager(opened.manager)).toBe(true);

  const agentMessages = opened.manager.buildSessionContext().messages.slice();
  const session = { agent: { state: { messages: agentMessages } } };
  const snapshot = capturePlayerOneCompactionSafeSeamSnapshot({
    session,
    sessionManager: opened.manager,
  });
  expect(snapshot).toBeDefined();

  const syntheticError = buildSyntheticPauseAssistant();
  opened.manager.appendMessage(syntheticError);
  session.agent.state.messages.push(syntheticError as AgentMessage);
  return { originalBytes, opened, session, snapshot };
}

async function measureRepairBytesRead(file: string): Promise<number> {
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
    expect(await repairSessionFileIfNeeded({ sessionFile: file })).toEqual({ repaired: false, droppedLines: 0 });
  } finally {
    spy.mockRestore();
  }
  return total;
}

describe("a chat's cards when the pause line is taken back", () => {
  const SESSION = "agent:main:main";

  /** Pauses and takes the line back with a card shown in the chat; says whether the card must be rebuilt. */
  async function cardIsStaleAfterPause(beforeRemoval?: (file: string) => void): Promise<boolean> {
    const { file } = createCompactedFixture();
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    uiInstancesMigration.run({ db, log: { info() {}, warn() {} } });
    const store = createUiInstancesStore({ db, now: () => 0 });
    const stopWatch = ensureUiCardsTranscriptWatch(store);
    try {
      const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);
      store.create(
        {
          version: "v0.9.1",
          catalogue: "player-one-chat@1",
          uiId: "ui_abcdefghijklmnopqrst",
          sessionKey: SESSION,
          projectId: null,
          title: "T",
          spec: { components: [] },
          data: {},
          finalActions: ["ok"],
          wait: true,
          round: 1,
          revision: 1,
          state: "open",
          allowedSenders: null,
          chatPending: false,
          ownerAgentId: null,
          notes: null,
          createdAt: "t0",
          updatedAt: "t0",
          answeredEntryId: null,
        },
        { transcriptPath: file },
      );
      beforeRemoval?.(file);
      const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
        request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
        snapshot,
        session,
        sessionManager: opened.manager,
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
      });
      expect(removed).toBe(true);
      return store.sessionIsStale(SESSION);
    } finally {
      stopWatch();
      db.close();
    }
  }

  it("stay current when only that line goes", async () => {
    expect(await cardIsStaleAfterPause()).toBe(false);
  });

  it("are rebuilt when the whole transcript had to be written again", async () => {
    const tearLastLine = (file: string) => fs.truncateSync(file, fs.statSync(file).size - 12);
    expect(await cardIsStaleAfterPause(tearLastLine)).toBe(true);
  });
});

describe("removePlayerOneCompactionSafeSeamSyntheticTail bounded tail-truncate", () => {
  it("truncates only the verified synthetic tail line without rehydrating a tail-loaded SessionManager", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { originalBytes, opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    // Clean fast path must stay tail-loaded instead of rehydrating the entire file into V8 heap.
    expect(isTailLoadedSessionManager(opened.manager)).toBe(true);
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
    // Rebased repair watermark must let the next turn verify in 0 bytes instead of full-file rescan.
    expect(await measureRepairBytesRead(file)).toBe(0);
  });

  it("falls back to full rehydrate + rewrite on a torn last line", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { originalBytes, opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    // Tear the final synthetic line on disk (drop its last 12 bytes, leaving no trailing newline).
    const currentSize = fs.statSync(file).size;
    fs.truncateSync(file, currentSize - 12);
    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
  });

  it("falls back to full rehydrate + rewrite when a concurrent append landed after the synthetic line", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    // Simulate another writer appending an entry after the synthetic pause line.
    const extraLine = `${JSON.stringify({
      type: "message",
      id: "conc0001",
      parentId: opened.manager.getLeafId(),
      timestamp: "2026-12-06T00:07:00.000Z",
      message: { role: "user", content: "concurrent system notice", timestamp: 21_000 },
    })}\n`;
    fs.appendFileSync(file, extraLine, "utf-8");
    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    // Note: the pre-existing full-rewrite fallback rewrites from `memEntries` (so
    // out-of-process appended lines are lost on fallback). Assert prefix integrity
    // and removal of the synthetic pause line without pinning that loss.
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.toString("utf-8")).not.toContain(PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE);
  });

  it("falls back to full rehydrate + rewrite when the file inode changed since snapshot", async () => {
    const { dir, file, prefixBytes } = createCompactedFixture();
    const { originalBytes, opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    // Replace the file via atomic rename with identical bytes (new inode).
    const replacement = path.join(dir, "replaced.jsonl");
    fs.writeFileSync(replacement, fs.readFileSync(file));
    fs.renameSync(replacement, file);
    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.equals(originalBytes)).toBe(true);
  });

  it("aborts tail truncate and falls back when the file changes after the tail read but before ftruncate", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    const realReadSync = fs.readSync.bind(fs) as (...readArgs: unknown[]) => number;
    let injected = false;
    vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
      const result = realReadSync(...args);
      // On the multi-byte read of the synthetic tail line, simulate a concurrent append right before ftruncate.
      const length = args[3];
      if (!injected && typeof length === "number" && length > 1) {
        injected = true;
        fs.appendFileSync(
          file,
          `${JSON.stringify({
            type: "message",
            id: "toctou01",
            parentId: opened.manager.getLeafId(),
            timestamp: "2026-12-06T00:07:01.000Z",
            message: { role: "user", content: "mid-verify append", timestamp: 21_001 },
          })}\n`,
          "utf-8",
        );
      }
      return result;
    }) as typeof fs.readSync);
    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");

    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    // Note: the pre-existing full-rewrite fallback rewrites from `memEntries` (so
    // out-of-process appended lines are lost on fallback). Assert prefix integrity
    // and removal of the synthetic pause line without pinning that loss.
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
    expect(onDisk.toString("utf-8")).not.toContain(PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE);
  });

  it("falls back without truncating when the final line has the exact same length but a mutated timestamp digit", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    const diskText = fs.readFileSync(file, "utf-8");
    const lastNl = diskText.lastIndexOf("\n", diskText.length - 2);
    const tail = diskText.slice(lastNl + 1);
    const mutatedTail = tail.replace('"timestamp":20000', '"timestamp":20001');
    expect(mutatedTail).not.toBe(tail);
    expect(Buffer.byteLength(mutatedTail, "utf-8")).toBe(Buffer.byteLength(tail, "utf-8"));
    const fd = fs.openSync(file, "r+");
    try {
      const startOffset = Buffer.byteLength(diskText.slice(0, lastNl + 1), "utf-8");
      fs.writeSync(fd, Buffer.from(mutatedTail, "utf-8"), 0, Buffer.byteLength(mutatedTail, "utf-8"), startOffset);
    } finally {
      fs.closeSync(fd);
    }

    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");
    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
  });

  it("falls back without truncating when the final line is a same-length real user message with a different id", async () => {
    const { file, prefixBytes } = createCompactedFixture();
    const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    const diskText = fs.readFileSync(file, "utf-8");
    const lastNl = diskText.lastIndexOf("\n", diskText.length - 2);
    const tail = diskText.slice(lastNl + 1);
    const tailBytes = Buffer.byteLength(tail, "utf-8");

    const buildRealUserLine = (padLen: number) =>
      `${JSON.stringify({
        type: "message",
        id: "realuser",
        parentId: snapshot?.leafBeforeId ?? null,
        timestamp: "2026-12-06T00:07:05.000Z",
        message: { role: "user", content: "x".repeat(padLen), timestamp: 21_005 },
      })}\n`;
    const baseLen = Buffer.byteLength(buildRealUserLine(0), "utf-8");
    expect(tailBytes).toBeGreaterThan(baseLen);
    const realUserLine = buildRealUserLine(tailBytes - baseLen);
    expect(Buffer.byteLength(realUserLine, "utf-8")).toBe(tailBytes);

    const fd = fs.openSync(file, "r+");
    try {
      const startOffset = Buffer.byteLength(diskText.slice(0, lastNl + 1), "utf-8");
      fs.writeSync(fd, Buffer.from(realUserLine, "utf-8"), 0, tailBytes, startOffset);
    } finally {
      fs.closeSync(fd);
    }

    const ftruncateSpy = vi.spyOn(fs, "ftruncateSync");
    const removed = removePlayerOneCompactionSafeSeamSyntheticTail({
      request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
      snapshot,
      session,
      sessionManager: opened.manager,
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    });

    expect(removed).toBe(true);
    expect(ftruncateSpy).not.toHaveBeenCalled();
    expect(isTailLoadedSessionManager(opened.manager)).toBe(false);
    // Assert only that ftruncate was skipped and the prefix stayed intact (do not
    // pin the pre-existing full-rewrite fallback dropping the out-of-band line).
    const onDisk = fs.readFileSync(file);
    expect(onDisk.subarray(0, prefixBytes.length).equals(prefixBytes)).toBe(true);
  });

  it("refuses a symlink swapped into the transcript path with ELOOP", async () => {
    const { dir, file } = createCompactedFixture();
    const { opened, session, snapshot } = await openTailAndAppendSynthetic(file);

    const innocentTarget = path.join(dir, "innocent.json");
    fs.writeFileSync(innocentTarget, '{"keep":"intact"}\n', "utf-8");
    fs.unlinkSync(file);
    fs.symlinkSync(innocentTarget, file);

    expect(() =>
      removePlayerOneCompactionSafeSeamSyntheticTail({
        request: { cause: "trigger", requestedAt: 20_000, source: "auto" } as never,
        snapshot,
        session,
        sessionManager: opened.manager,
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-sonnet-5-5",
      }),
    ).toThrow(/ELOOP/);
    expect(fs.readFileSync(innocentTarget, "utf-8")).toBe('{"keep":"intact"}\n');
  });
});

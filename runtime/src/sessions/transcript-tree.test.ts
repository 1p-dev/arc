import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { readHistoryPage } from "../gateway/chat-history-index.js";
import {
  onSessionTranscriptMutation,
  type SessionTranscriptMutation,
} from "./transcript-mutations.js";
import { classifyTranscriptSeqEntry } from "./transcript-records.js";
import {
  applyDeletePlan,
  extractCoherentPath,
  indexTranscript,
  planDelete,
  resolveCoherentPath,
  writeRangesFromSource,
} from "./transcript-tree.js";

// The mutation resolvers (chat.fork / chat.rewind / chat.deleteMessage) MUST
// number `seq` with the same basis as the paged history index the UI reads
// (chat.history.page / gateway chat-history-index.ts): message, compaction, and
// model/effort switch markers each take one slot; everything else takes none.
// Regression under test (operator bug 2026-07-07, introduced by 5a00bcdd in
// v0.3.61): the paged index started counting switch markers so dividers render,
// but transcript-tree kept the old message+compaction basis -- "Fork from here"
// on any message after a marker resolved to a LATER entry, and near the tail
// failed outright with empty_transcript.

let tmpDir: string;
let transcriptPath: string;
const SESSION = "test-session";

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "transcript-tree-"));
  setEasyDbPathForTests(nodePath.join(tmpDir, "easy.db"));
  transcriptPath = nodePath.join(tmpDir, "transcript.jsonl");
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

type Entry = Record<string, unknown>;

function msg(
  id: string,
  parentId: string | null,
  role: string,
  text: string,
  usage?: Record<string, unknown>,
): Entry {
  return {
    id,
    parentId,
    type: "message",
    message: {
      role,
      content: [{ type: "text", text }],
      timestamp: "2026-06-01T10:00:00.000Z",
      ...(usage ? { usage } : {}),
    },
  };
}

// Marker records mirror real pi transcripts: they carry id + parentId and sit
// ON the parent chain (children point through them).
function piModel(id: string, parentId: string | null, modelId: string): Entry {
  return {
    id,
    parentId,
    type: "model_change",
    provider: "anthropic",
    modelId,
    timestamp: "2026-06-01T09:59:00.000Z",
  };
}
function piThinking(id: string, parentId: string | null, thinkingLevel: string): Entry {
  return {
    id,
    parentId,
    type: "thinking_level_change",
    thinkingLevel,
    timestamp: "2026-06-01T09:59:00.000Z",
  };
}
function snapModel(id: string, parentId: string | null, modelId: string): Entry {
  return {
    id,
    parentId,
    type: "custom",
    customType: "model-snapshot",
    data: { timestamp: 1748772000000, provider: "xai", modelApi: "x", modelId },
  };
}
function snapThinking(id: string, parentId: string | null, thinkingLevel: string): Entry {
  return {
    id,
    parentId,
    type: "custom",
    customType: "thinking-snapshot",
    data: { timestamp: 1748772000000, thinkingLevel },
  };
}

function writeTranscript(entries: (Entry | string)[]): void {
  const lines = entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e)));
  nodeFs.writeFileSync(transcriptPath, lines.join("\n") + "\n", "utf8");
}

/** Map a byte offset back to the parsed line that starts there. */
function entryAtByte(byteStart: number): Entry | null {
  const raw = nodeFs.readFileSync(transcriptPath, "utf8");
  let offset = 0;
  for (const line of raw.split("\n")) {
    if (offset === byteStart) {
      try {
        return JSON.parse(line) as Entry;
      } catch {
        return null;
      }
    }
    offset += Buffer.byteLength(line, "utf8") + 1;
  }
  return null;
}

function leafOf(pathRanges: { byteStart: number; byteEnd: number }[]): Entry | null {
  if (pathRanges.length === 0) return null;
  return entryAtByte(pathRanges[pathRanges.length - 1].byteStart);
}

function msgText(e: Entry | null): string | null {
  const content = (e?.message as { content?: { text?: string }[] } | undefined)?.content;
  return content?.[0]?.text ?? null;
}

// The operator-bug shape: a session that opens with baseline markers and
// switches model/effort mid-conversation. UI seqs: 1..4 markers/messages
// interleaved as annotated.
function operatorShapedTranscript(): void {
  writeTranscript([
    { type: "session", id: "s1", version: 3 },
    piModel("m1", null, "claude-opus-4-8"), //        seq 1 (baseline marker)
    piThinking("t1", "m1", "low"), //                 seq 2 (baseline marker)
    msg("e1", "t1", "user", "one"), //                seq 3
    msg("e2", "e1", "assistant", "two"), //           seq 4
    { id: "x1", parentId: "e2", type: "custom", customType: "openclaw:prompt-error", data: {} }, // no seq
    snapModel("m2", "x1", "grok-4.3"), //             seq 5 (real switch)
    snapThinking("t2", "m2", "high"), //              seq 6 (absorbed by 5)
    msg("e3", "t2", "user", "three"), //              seq 7
    {
      id: "cm1",
      parentId: "e3",
      type: "custom_message",
      message: undefined,
      data: { note: "no seq" },
    }, // no seq
    msg("e4", "e3", "assistant", "four"), //          seq 8 (the tail message)
  ]);
}

async function captureMutations(run: () => Promise<void>): Promise<SessionTranscriptMutation[]> {
  const mutations: SessionTranscriptMutation[] = [];
  const unsubscribe = onSessionTranscriptMutation((mutation) => mutations.push(mutation));
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return mutations;
}

describe("classifyTranscriptSeqEntry", () => {
  it("counts messages, compactions, and all four switch-marker shapes; nothing else", () => {
    expect(classifyTranscriptSeqEntry(msg("a", null, "user", "x"))).toBe("message");
    expect(classifyTranscriptSeqEntry({ type: "compaction", id: "c" })).toBe("compaction");
    expect(classifyTranscriptSeqEntry(piModel("a", null, "m"))).toBe("model_change");
    expect(classifyTranscriptSeqEntry(snapModel("a", null, "m"))).toBe("model_change");
    expect(classifyTranscriptSeqEntry(piThinking("a", null, "low"))).toBe("thinking_change");
    expect(classifyTranscriptSeqEntry(snapThinking("a", null, "low"))).toBe("thinking_change");
    expect(classifyTranscriptSeqEntry({ type: "session", id: "s" })).toBeNull();
    expect(
      classifyTranscriptSeqEntry({ type: "custom", customType: "openclaw:prompt-error" }),
    ).toBeNull();
    expect(classifyTranscriptSeqEntry({ type: "custom_message", data: {} })).toBeNull();
    expect(
      classifyTranscriptSeqEntry({
        type: "custom_message",
        customType: "openclaw.mid_turn_message",
        display: false,
        details: { displayText: "steer" },
      }),
    ).toBe("message");
    expect(
      classifyTranscriptSeqEntry({
        type: "custom_message",
        customType: "openclaw.mid_turn_message",
        display: false,
        details: {},
      }),
    ).toBeNull();
    expect(classifyTranscriptSeqEntry({ type: "model_change_v2" })).toBeNull();
    expect(classifyTranscriptSeqEntry(null)).toBeNull();
    expect(classifyTranscriptSeqEntry("text")).toBeNull();
  });
});

describe("seq parity between the paged history and the mutation resolver", () => {
  it("resolves every paged message seq to the exact message the UI clicked", async () => {
    operatorShapedTranscript();
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    const index = await indexTranscript(transcriptPath);

    const rendered = page.messages as {
      role: string;
      content?: { text?: string }[];
      __openclaw?: { seq?: number; kind?: string };
    }[];
    const messageItems = rendered.filter(
      (m) => !m.__openclaw?.kind || m.__openclaw.kind === "system",
    );
    expect(messageItems.length).toBe(4);

    for (const item of messageItems) {
      const seq = item.__openclaw?.seq;
      expect(seq).toBeTypeOf("number");
      const resolved = resolveCoherentPath(index, seq!);
      expect(resolved.targetFound).toBe(true);
      expect(resolved.reachedRoot).toBe(true);
      expect(msgText(leafOf(resolved.pathRanges))).toBe(item.content?.[0]?.text);
    }
  });

  it("REGRESSION: forks at the tail message of a marker-bearing chat (was empty_transcript)", async () => {
    operatorShapedTranscript();
    const page = readHistoryPage(SESSION, transcriptPath, { limit: 100 });
    // The UI hands back the seq of the newest message -- 8 here, while only 6
    // message+compaction records exist. Pre-fix this failed targetFound.
    const tail = page.messages[page.messages.length - 1] as {
      __openclaw?: { seq?: number };
      content?: { text?: string }[];
    };
    expect(tail.__openclaw?.seq).toBe(8);

    const extract = await extractCoherentPath(transcriptPath, 8);
    expect(extract.targetFound).toBe(true);
    expect(extract.reachedRoot).toBe(true);
    expect(msgText(leafOf(extract.pathRanges))).toBe("four");
    // The coherent path runs through the markers (they are chain links) and
    // skips the off-seq custom records only if they are off-chain -- here the
    // prompt-error custom IS a chain link, so everything root->leaf is kept
    // except the trailing custom_message (a non-chain sibling of e4).
    expect(extract.messageCount).toBe(4);
  });

  it("deletes the message the UI addressed, not a later entry", async () => {
    operatorShapedTranscript();
    // UI seq 7 = message e3 ("three"). Pre-fix, the resolver counted 7 as the
    // 7th message record -- past the end, message_not_found; on longer chats it
    // silently deleted the wrong line.
    const index = await indexTranscript(transcriptPath);
    const plan = planDelete(index, new Set([7]));
    expect(plan.ok).toBe(true);
    expect([...plan.removedIds]).toEqual(["e3"]);
  });
});

describe("marker-landing cutoffs", () => {
  it("cuts just before a divider when the cutoff lands on it", async () => {
    operatorShapedTranscript();
    // seq 5 is the rendered model divider (m2); the conversation entry just
    // before it is e2 ("two").
    const extract = await extractCoherentPath(transcriptPath, 5);
    expect(extract.targetFound).toBe(true);
    expect(extract.reachedRoot).toBe(true);
    expect(msgText(leafOf(extract.pathRanges))).toBe("two");
  });

  it("flags a cutoff in the leading baseline-marker prefix as steppedOffStart", async () => {
    operatorShapedTranscript();
    // seq 1 is the session-open model marker -- nothing conversational before
    // it. chat.rewind maps steppedOffStart to the rewind-to-zero wipe (the
    // UI's replay of the FIRST message sends minSeq-1, which lands here);
    // chat.fork still refuses (nothing to fork).
    const extract = await extractCoherentPath(transcriptPath, 1);
    expect(extract.targetFound).toBe(false);
    expect(extract.steppedOffStart).toBe(true);
    expect(extract.pathRanges).toHaveLength(0);
  });

  it("does NOT flag a past-the-end cutoff as steppedOffStart (genuine no-op)", async () => {
    operatorShapedTranscript();
    const extract = await extractCoherentPath(transcriptPath, 999);
    expect(extract.targetFound).toBe(false);
    expect(extract.steppedOffStart).toBe(false);
    expect(extract.pathRanges).toHaveLength(0);
  });

  it("reports a marker with a missing parent as incoherent instead of wiping to the header", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      piModel("missing-marker", "missing-parent", "grok-4.3"),
    ]);

    const extract = await extractCoherentPath(transcriptPath, 1);
    expect(extract.targetFound).toBe(true);
    expect(extract.steppedOffStart).toBe(false);
    expect(extract.reachedRoot).toBe(false);
  });

  it("reports a marker parent cycle as incoherent without hanging", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      piModel("marker-a", "marker-b", "grok-4.3"),
      piThinking("marker-b", "marker-a", "high"),
    ]);

    const extract = await extractCoherentPath(transcriptPath, 2);
    expect(extract.targetFound).toBe(true);
    expect(extract.steppedOffStart).toBe(false);
    expect(extract.reachedRoot).toBe(false);
  });

  it("steps a whole-session fork back past a trailing marker", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
      snapModel("m1", "e2", "grok-4.3"), // trailing marker, no message after
    ]);
    const extract = await extractCoherentPath(transcriptPath, Infinity);
    expect(extract.targetFound).toBe(true);
    expect(extract.reachedRoot).toBe(true);
    expect(msgText(leafOf(extract.pathRanges))).toBe("two");
  });

  it("uses trailing non-seq context as the physical whole-session leaf", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("measured", null, "assistant", "measured", {
        input: 1_000,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      {
        type: "branch_summary",
        id: "summary",
        parentId: "measured",
        fromId: "measured",
        summary: "branch ".repeat(400),
      },
      snapModel("trailing-model", "summary", "grok-4.3"),
    ]);

    const extract = await extractCoherentPath(transcriptPath, Infinity);
    expect(extract.targetFound).toBe(true);
    expect(leafOf(extract.pathRanges)?.id).toBe("summary");
    expect(extract.projectedInputTokens).toBeGreaterThan(1_500);
  });
});

describe("unchanged non-marker behaviour", () => {
  it("counts compactions and refuses a cutoff detached from the root", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      { type: "compaction", id: "c1", parentId: "e1", timestamp: "2026-06-01T10:01:00.000Z" }, // seq 2
      msg("e2", "c1", "assistant", "after compaction"), //                                       seq 3
      msg("orphan", "missing-parent", "user", "detached"), //                                    seq 4
    ]);
    const okExtract = await extractCoherentPath(transcriptPath, 3);
    expect(okExtract.targetFound).toBe(true);
    expect(okExtract.reachedRoot).toBe(true);

    const detached = await extractCoherentPath(transcriptPath, 4);
    expect(detached.targetFound).toBe(true);
    expect(detached.reachedRoot).toBe(false);
  });

  it("keeps whole-session forks working on marker-free transcripts", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
    ]);
    const extract = await extractCoherentPath(transcriptPath, Infinity);
    expect(extract.targetFound).toBe(true);
    expect(extract.reachedRoot).toBe(true);
    expect(extract.messageCount).toBe(2);
    expect(msgText(leafOf(extract.pathRanges))).toBe("two");
  });
});

describe("selected-path usage projection", () => {
  it("restores the provider measurement from a larger pre-compaction sibling path", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("root", null, "user", "opening"), // seq 1
      msg("large", "root", "assistant", "large branch", {
        input: 3,
        output: 8,
        cacheRead: 149_635,
        cacheWrite: 4_211,
      }), // seq 2: projected next turn = 153,857
      { type: "compaction", id: "compact", parentId: "root", summary: "checkpoint" }, // seq 3
      msg("small", "compact", "assistant", "small branch", {
        input: 27_384,
        output: 13,
        cacheRead: 0,
        cacheWrite: 0,
      }), // seq 4: current projected next turn = 27,397
    ]);

    const index = await indexTranscript(transcriptPath);
    expect(resolveCoherentPath(index, Infinity).projectedInputTokens).toBe(27_397);
    expect(resolveCoherentPath(index, 2).projectedInputTokens).toBe(153_857);
  });

  it("adds only an estimated unmeasured tail after the latest provider snapshot", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("measured", null, "assistant", "measured", {
        input: 1_000,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      msg("tail", "measured", "user", "x".repeat(1_000)),
    ]);

    const projection = (await extractCoherentPath(transcriptPath, 2)).projectedInputTokens;
    expect(projection).toBeGreaterThan(1_100);
    expect(projection).toBeLessThan(1_500);
    const conservative = (await extractCoherentPath(transcriptPath, 2))
      .conservativeProjectedInputTokens;
    expect(conservative).toBeGreaterThan(projection!);
  });

  it("rebuilds from the checkpoint instead of carrying a stale pre-compaction measurement", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("measured", null, "assistant", "measured", {
        input: 50_000,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      { type: "compaction", id: "compact", parentId: "measured", summary: "checkpoint" },
    ]);

    const projection = await extractCoherentPath(transcriptPath, 2);
    expect(projection.projectedInputTokens).toBeGreaterThan(0);
    expect(projection.projectedInputTokens).toBeLessThan(50_000);
    expect(projection.conservativeProjectedInputTokens).toBeGreaterThanOrEqual(
      projection.projectedInputTokens!,
    );
  });

  it("mirrors Pi's retained-trail ordering after compaction", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("discarded", null, "user", "old prefix ".repeat(2_000)),
      msg("kept", "discarded", "user", "retained trail ".repeat(200)),
      {
        type: "compaction",
        id: "compact",
        parentId: "kept",
        firstKeptEntryId: "kept",
        summary: "checkpoint",
      },
    ]);

    const projection = await extractCoherentPath(transcriptPath, 3);
    expect(projection.projectedInputTokens).toBeGreaterThan(500);
    expect(projection.projectedInputTokens).toBeLessThan(5_000);
    expect(projection.conservativeProjectedInputTokens).toBeGreaterThan(
      projection.projectedInputTokens!,
    );
  });

  it("estimates custom messages and branch summaries after a provider measurement", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("measured", null, "assistant", "measured", {
        input: 1_000,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
      }),
      {
        type: "branch_summary",
        id: "summary",
        parentId: "measured",
        fromId: "measured",
        summary: "branch ".repeat(400),
      },
      {
        type: "custom_message",
        id: "steer",
        parentId: "summary",
        customType: "openclaw.mid_turn_message",
        content: "steer ".repeat(400),
        display: true,
        details: { displayText: "visible steer" },
      },
    ]);

    const projection = resolveCoherentPath(await indexTranscript(transcriptPath), Infinity);
    expect(projection.projectedInputTokens).toBeGreaterThan(1_500);
    expect(projection.conservativeProjectedInputTokens).toBeGreaterThan(
      projection.projectedInputTokens!,
    );
  });
});

describe("compaction boundary deletion", () => {
  it("protects the retained-trail entry referenced by a surviving compaction", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("discarded", null, "user", "old prefix"),
      msg("kept", "discarded", "user", "retained trail"),
      {
        type: "compaction",
        id: "compact",
        parentId: "kept",
        firstKeptEntryId: "kept",
        summary: "checkpoint",
      },
      msg("after", "compact", "assistant", "after compaction"),
    ]);

    const plan = planDelete(await indexTranscript(transcriptPath), new Set([2]));
    expect(plan).toMatchObject({ ok: false, error: "compaction_protected" });
    expect(plan.removedIds.size).toBe(0);
  });
});

describe("mutation publication", () => {
  it("registers a fork destination as a replacement after the write completes", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
    ]);
    const extract = await extractCoherentPath(transcriptPath, Infinity);
    const forkPath = nodePath.join(tmpDir, "fork.jsonl");

    const mutations = await captureMutations(() =>
      writeRangesFromSource({
        sourceFile: transcriptPath,
        destination: forkPath,
        headerLine: JSON.stringify({ type: "session", id: "fork", version: 3 }),
        ranges: extract.pathRanges,
        inPlace: false,
      }),
    );

    expect(nodeFs.existsSync(forkPath)).toBe(true);
    expect(mutations).toEqual([
      expect.objectContaining({
        kind: "invalidate",
        path: nodePath.resolve(forkPath),
        reason: "replace",
      }),
    ]);
  });

  it("publishes a rewrite after an in-place rewind rename", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
    ]);
    const extract = await extractCoherentPath(transcriptPath, 1);

    const mutations = await captureMutations(() =>
      writeRangesFromSource({
        sourceFile: transcriptPath,
        destination: transcriptPath,
        headerLine: extract.headerLine!,
        ranges: extract.pathRanges,
        inPlace: true,
      }),
    );

    expect(mutations).toEqual([
      expect.objectContaining({
        kind: "invalidate",
        path: nodePath.resolve(transcriptPath),
        reason: "rewrite",
      }),
    ]);
  });

  it("publishes a rewrite after a delete plan rename", async () => {
    writeTranscript([
      { type: "session", id: "s1", version: 3 },
      msg("e1", null, "user", "one"),
      msg("e2", "e1", "assistant", "two"),
    ]);
    const plan = planDelete(await indexTranscript(transcriptPath), new Set([1]));
    expect(plan.ok).toBe(true);

    const mutations = await captureMutations(() => applyDeletePlan(transcriptPath, plan));

    expect(mutations).toEqual([
      expect.objectContaining({
        kind: "invalidate",
        path: nodePath.resolve(transcriptPath),
        reason: "rewrite",
      }),
    ]);
  });
});

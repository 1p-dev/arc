import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendCompactionStatusToTranscript,
  type CompactionStatusEdgeData,
  type CompactionStatusState,
} from "../agents/compaction-status.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { classifyTranscriptSeqEntry } from "../sessions/transcript-records.js";
import { deriveCompactionReportFacts, withCompactionReportFacts } from "./compaction-report-facts.js";
import { listSessionCompactionReports, upsertCompactionReportFromEntry } from "./compaction-reports-store.js";

// What started each finished compaction and its sizes, for the session's list
// of compactions (chat.reports.list). Old entries lack facts and leave them
// absent; new ones carry what started them.

function edge(state: CompactionStatusState, data: Record<string, unknown> = {}): CompactionStatusEdgeData {
  return { operationId: "cmp-1", state, data: { source: "compaction", event: "status", state, ...data } };
}

const REDUCTIVENESS = {
  sourcePrefixTokens: 90_000,
  replacementTokens: 8_000,
  minimumSavingsTokens: 1_000,
  savingsTokens: 82_000,
};

describe("deriveCompactionReportFacts", () => {
  it.each([
    ["the operator", { requestSource: "user", requestedBy: "operator-1" }, "operator"],
    ["the agent", { requestSource: "agent" }, "agent"],
    ["the trigger", { requestSource: "auto", autoCause: "trigger" }, "trigger"],
    ["idle", { requestSource: "auto", autoCause: "idle" }, "idle"],
    ["a request that did not fit", { requestSource: "auto", autoCause: "overflow" }, "overflow"],
  ])("names %s as what started it", (_who, request, startedBy) => {
    const facts = deriveCompactionReportFacts([
      edge("requested", { trigger: "manual", requestedAt: "2026-11-13T10:00:00.000Z", ...request }),
      edge("running"),
      edge("completed"),
    ]);
    expect(facts.startedBy).toBe(startedBy);
    expect(facts.requestSource).toBe(request.requestSource);
    expect(facts.requestedAt).toBe("2026-11-13T10:00:00.000Z");
  });

  it("reads an older entry's overflow trigger as a request that did not fit", () => {
    const facts = deriveCompactionReportFacts([edge("requested", { trigger: "overflow", requestSource: "auto" })]);
    expect(facts.startedBy).toBe("overflow");
  });

  it("reads Pi's own threshold, which writes no request, as the trigger", () => {
    expect(deriveCompactionReportFacts([edge("running", { trigger: "threshold" })]).startedBy).toBe("trigger");
    expect(deriveCompactionReportFacts([edge("running", { trigger: "overflow" })]).startedBy).toBe("overflow");
  });

  it("leaves what started it absent where an older entry does not say, keeping who asked", () => {
    const facts = deriveCompactionReportFacts([
      edge("requested", { trigger: "local_player_one", requestSource: "auto" }),
    ]);
    expect(facts.startedBy).toBeUndefined();
    expect(facts.requestSource).toBe("auto");
    expect(deriveCompactionReportFacts([edge("running"), edge("completed")])).toEqual({});
  });

  it("carries the completed entry's sizes, and none that do not add up", () => {
    expect(
      deriveCompactionReportFacts([edge("completed", { details: { reductiveness: REDUCTIVENESS } })]).sizes,
    ).toEqual({
      sourcePrefixTokens: 90_000,
      replacementTokens: 8_000,
      savingsTokens: 82_000,
    });
    const wrong = { ...REDUCTIVENESS, savingsTokens: 1 };
    expect(
      deriveCompactionReportFacts([edge("completed", { details: { reductiveness: wrong } })]).sizes,
    ).toBeUndefined();
    expect(deriveCompactionReportFacts([edge("completed", { details: {} })]).sizes).toBeUndefined();
  });

  it("uses provider output minus reasoning for the report summary size when reasoning is present", () => {
    const facts = deriveCompactionReportFacts([
      edge("completed", {
        details: {
          reductiveness: {
            sourcePrefixTokens: 648_336,
            replacementTokens: 16_687,
            minimumSavingsTokens: 1_000,
            savingsTokens: 631_649,
          },
          summaryUsage: {
            input: 1_843,
            output: 28_123,
            cacheRead: 729_059,
            cacheWrite: 0,
            reasoning: 11_800,
          },
        },
      }),
    ]);

    expect(facts.sizes).toEqual({
      sourcePrefixTokens: 648_336,
      replacementTokens: 16_323,
      savingsTokens: 632_013,
      reasoningTokens: 11_800,
    });
  });

  it("falls back to the model-aware reductiveness estimate when provider reasoning is absent", () => {
    const facts = deriveCompactionReportFacts([
      edge("completed", {
        details: {
          reductiveness: {
            sourcePrefixTokens: 648_336,
            replacementTokens: 16_687,
            minimumSavingsTokens: 1_000,
            savingsTokens: 631_649,
          },
          summaryUsage: {
            input: 1_843,
            output: 28_123,
            cacheRead: 729_059,
            cacheWrite: 0,
          },
        },
      }),
    ]);

    expect(facts.sizes).toEqual({
      sourcePrefixTokens: 648_336,
      replacementTokens: 16_687,
      savingsTokens: 631_649,
    });
  });

  it("handles zero reasoning tokens and ignores malformed reasoning > output", () => {
    const zeroReasoning = deriveCompactionReportFacts([
      edge("completed", {
        details: {
          reductiveness: REDUCTIVENESS,
          summaryUsage: { input: 500, output: 7_500, cacheRead: 80_000, cacheWrite: 0, reasoning: 0 },
        },
      }),
    ]);
    expect(zeroReasoning.sizes).toEqual({
      sourcePrefixTokens: 90_000,
      replacementTokens: 7_500,
      savingsTokens: 82_500,
      reasoningTokens: 0,
    });

    const invalidReasoning = deriveCompactionReportFacts([
      edge("completed", {
        details: {
          reductiveness: REDUCTIVENESS,
          summaryUsage: { input: 500, output: 5_000, cacheRead: 80_000, cacheWrite: 0, reasoning: 6_000 },
        },
      }),
    ]);
    expect(invalidReasoning.sizes).toEqual({
      sourcePrefixTokens: 90_000,
      replacementTokens: 8_000,
      savingsTokens: 82_000,
    });
  });
});

describe("withCompactionReportFacts on a real transcript", () => {
  const SESSION_KEY = "agent:main:chat:facts";
  const SESSION_ID = "session-facts";
  let directory = "";
  let transcriptPath = "";
  let entryNo = 0;

  function appendLine(value: Record<string, unknown>): void {
    fs.appendFileSync(transcriptPath, `${JSON.stringify(value)}\n`);
  }

  function appendMessage(text: string): void {
    entryNo += 1;
    appendLine({
      type: "message",
      id: `m${entryNo}`,
      parentId: null,
      timestamp: new Date(entryNo * 1000).toISOString(),
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }

  function appendCompaction(operationId: string | undefined): void {
    entryNo += 1;
    appendLine({
      type: "compaction",
      id: `c${entryNo}`,
      parentId: null,
      timestamp: new Date(entryNo * 1000).toISOString(),
      summary: `Summary ${entryNo}`,
      firstKeptEntryId: `m${entryNo - 1}`,
      tokensBefore: 100_000,
      ...(operationId ? { details: { operationId } } : {}),
    });
  }

  /** Index the transcript as the chat-history index does: a seq for each entry it counts, with its kind and role. */
  function indexTranscript(): void {
    const db = getPlayerOneDb();
    const now = "2026-11-13T10:00:00.000Z";
    db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?)`,
    ).run(SESSION_KEY, SESSION_ID, now, now, now);
    db.prepare(
      `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
       VALUES (?, ?, 7, ?, 0, ?)`,
    ).run(SESSION_ID, transcriptPath, fs.statSync(transcriptPath).size, now);
    const insert = db.prepare(
      `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const bytes = fs.readFileSync(transcriptPath);
    let start = 0;
    let seq = 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(0x0a, start);
      const line = bytes.subarray(start, end);
      const parsed = JSON.parse(line.toString("utf8")) as { message?: { role?: string } };
      const kind = classifyTranscriptSeqEntry(parsed);
      if (kind) {
        seq += 1;
        insert.run(SESSION_ID, seq, start, line.length, kind, parsed.message?.role ?? null);
        if (kind === "compaction") {
          upsertCompactionReportFromEntry(SESSION_KEY, parsed);
        }
      }
      start = end + 1;
    }
  }

  function status(
    operationId: string,
    state: CompactionStatusState,
    extra: Partial<Parameters<typeof appendCompactionStatusToTranscript>[0]> = {},
  ): void {
    const written = appendCompactionStatusToTranscript({ transcriptPath, operationId, state, ...extra });
    expect(written.ok, written.error).toBe(true);
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-report-facts-"));
    setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
    transcriptPath = path.join(directory, `${SESSION_ID}.jsonl`);
    entryNo = 0;
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: new Date(0).toISOString(), cwd: directory })}\n`,
    );
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("gives each line of the history what started it and its sizes, and an old compaction none", () => {
    // An older compaction, with no status entries at all.
    appendMessage("first");
    appendCompaction(undefined);
    // The operator's "Compact now".
    appendMessage("second");
    status("cmp-operator", "requested", {
      request: { requestSource: "user", requestedBy: "operator-1", requestedAt: "2026-11-13T10:01:00.000Z" },
    });
    status("cmp-operator", "running");
    appendCompaction("cmp-operator");
    status("cmp-operator", "completed", { report: { details: { reductiveness: REDUCTIVENESS } } });
    // A long message between them is never read for status entries.
    appendMessage("x".repeat(70 * 1024));
    // The trigger at a turn's end, by a run that only compacts.
    status("cmp-trigger", "requested", {
      trigger: "manual",
      request: { requestSource: "auto", autoCause: "trigger", requestedAt: "2026-11-13T10:02:00.000Z" },
    });
    status("cmp-trigger", "running");
    appendCompaction("cmp-trigger");
    status("cmp-trigger", "completed");
    indexTranscript();

    const reports = withCompactionReportFacts(SESSION_KEY, listSessionCompactionReports(SESSION_KEY));
    const byOperation = new Map(reports.map((report) => [report.operationId, report]));
    expect(reports).toHaveLength(3);
    expect(byOperation.get("cmp-operator")).toMatchObject({
      startedBy: "operator",
      requestSource: "user",
      requestedAt: "2026-11-13T10:01:00.000Z",
      sizes: { sourcePrefixTokens: 90_000, replacementTokens: 8_000, savingsTokens: 82_000 },
      report: expect.stringMatching(/^Summary/),
    });
    expect(byOperation.get("cmp-trigger")).toMatchObject({ startedBy: "trigger", requestSource: "auto" });
    expect(byOperation.get("cmp-trigger")).not.toHaveProperty("sizes");
    const old = reports.find((report) => !report.operationId.startsWith("cmp-"));
    expect(old).toBeDefined();
    expect(old).not.toHaveProperty("startedBy");
    expect(old).not.toHaveProperty("sizes");
  });

  it("records a cause only for the runtime's own request", () => {
    appendMessage("first");
    status("cmp-agent", "requested", {
      request: { requestSource: "agent", autoCause: "trigger", requestedAt: "2026-11-13T10:03:00.000Z" },
    });
    appendCompaction("cmp-agent");
    status("cmp-agent", "completed");
    indexTranscript();

    const [report] = withCompactionReportFacts(SESSION_KEY, listSessionCompactionReports(SESSION_KEY));
    expect(report).toMatchObject({ startedBy: "agent", requestSource: "agent" });
    const written = fs.readFileSync(transcriptPath, "utf8");
    expect(written).not.toContain('"autoCause"');
  });

  it("gives the reports as they are for a session not yet indexed, or an index behind its transcript", () => {
    appendMessage("first");
    status("cmp-x", "requested", { request: { requestSource: "user", requestedAt: "2026-11-13T10:04:00.000Z" } });
    appendCompaction("cmp-x");
    const line = fs.readFileSync(transcriptPath, "utf8").trim().split("\n").at(-1)!;
    upsertCompactionReportFromEntry(SESSION_KEY, JSON.parse(line));
    const reports = listSessionCompactionReports(SESSION_KEY);
    expect(withCompactionReportFacts(SESSION_KEY, reports)).toEqual(reports);

    // The index's offsets point at bytes the transcript no longer holds there.
    indexTranscript();
    fs.writeFileSync(transcriptPath, "not json\n".repeat(2_000));
    expect(withCompactionReportFacts(SESSION_KEY, reports)).toEqual(reports);
  });
});

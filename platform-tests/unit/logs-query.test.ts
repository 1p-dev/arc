import { describe, expect, it, vi } from "vitest";

import { createLogsQueryTool } from "../../runtime/src/agents/tools/logs-query.js";

const NOW = new Date("2026-08-12T12:00:00.000Z");

type RecentLine = { time: string; line: string };

type RecentLinesResult = {
  available: boolean;
  lines: RecentLine[];
  scannedBytes: number;
  filesScanned: number;
  candidateFiles: number;
  scanTruncated: boolean;
  readErrors: number;
  rangeStartReached: boolean;
};

function tslogLine(
  time: string,
  level: "info" | "warn" | "error",
  message: string,
  subsystem = "plugins",
): RecentLine {
  const subsystemField = JSON.stringify({ subsystem });
  return {
    time,
    line: JSON.stringify({
      time,
      0: subsystemField,
      1: message,
      _meta: {
        name: subsystemField,
        logLevelName: level.toUpperCase(),
        date: time,
      },
    }),
  };
}

function recentLines(
  lines: RecentLine[],
  overrides: Partial<RecentLinesResult> = {},
): RecentLinesResult {
  return {
    available: true,
    lines,
    scannedBytes: lines.reduce((total, item) => total + Buffer.byteLength(item.line), 0),
    filesScanned: 1,
    candidateFiles: 1,
    scanTruncated: false,
    readErrors: 0,
    rangeStartReached: true,
    ...overrides,
  };
}

function textPayload(result: { content: Array<{ text: string }> }): Record<string, any> {
  return JSON.parse(result.content[0]!.text) as Record<string, any>;
}

// `details` rides only on the tool's error arm, so reading it off the result
// union is the test assuming the call failed. Narrowed here instead: this says
// "an error result was expected" and fails with the successful payload in hand.
function errorDetails(result: { content: unknown; details?: unknown }): Record<string, unknown> {
  const details = result.details;
  if (details === null || typeof details !== "object") {
    throw new Error(`expected an error result carrying details, got ${JSON.stringify(result)}`);
  }
  return details as Record<string, unknown>;
}

async function runQuery(result: RecentLinesResult, params: Record<string, unknown> = {}) {
  const readRecentLines = vi.fn(async (_request: { maxBytes?: number }) => result);
  const tool = createLogsQueryTool({ readRecentLines, now: () => NOW });
  const response = await tool.execute("logs-query-test", params);
  return { response, payload: textPayload(response), readRecentLines };
}

describe("logs_query", () => {
  it("serves the reported warn/2h/100 query from JSONL, including untagged gateway warnings", async () => {
    const lines = [
      tslogLine(
        "2026-08-12T10:15:00.000Z",
        "info",
        "[orch] lvl=info evt=tick-complete job=474d0ec4",
      ),
      tslogLine(
        "2026-08-12T10:30:00.000Z",
        "warn",
        "Gateway is draining before restart",
        "gateway",
      ),
      tslogLine(
        "2026-08-12T11:00:00.000Z",
        "warn",
        "[orch] lvl=warn evt=stale-active-run job=474d0ec4 pending=2",
      ),
      tslogLine(
        "2026-08-12T11:30:00.000Z",
        "error",
        "[health] lvl=error evt=rpc-failed detail=timeout",
      ),
    ];

    const { payload, readRecentLines } = await runQuery(recentLines(lines), {
      level: "warn",
      since: "2h",
      limit: 100,
    });

    expect(readRecentLines).toHaveBeenCalledWith(expect.objectContaining({
      sinceMs: Date.parse("2026-08-12T10:00:00.000Z"),
    }));
    expect(payload).toMatchObject({
      since: "2026-08-12T10:00:00.000Z",
      filters: { level: "warn" },
      totalMatched: 3,
      returned: 3,
      complete: true,
      truncated: false,
    });
    expect(payload.entries.map((entry: Record<string, unknown>) => entry.level)).toEqual([
      "warn",
      "warn",
      "error",
    ]);
    expect(payload.entries.some((entry: Record<string, unknown>) =>
      String(entry.message).includes("Gateway is draining"))).toBe(true);
    expect(payload.entries.some((entry: Record<string, unknown>) =>
      entry.evt === "stale-active-run")).toBe(true);
  });

  it("converts an ISO since value to the exact reader cutoff", async () => {
    const { payload, readRecentLines } = await runQuery(recentLines([]), {
      since: "2026-08-12T09:45:30.000Z",
    });

    expect(readRecentLines).toHaveBeenCalledWith(expect.objectContaining({
      sinceMs: Date.parse("2026-08-12T09:45:30.000Z"),
    }));
    expect(payload.since).toBe("2026-08-12T09:45:30.000Z");
  });

  it("queries a historical range with relative start and end points", async () => {
    const lines = [
      tslogLine("2026-08-11T11:00:00.000Z", "warn", "too old", "gateway"),
      tslogLine("2026-08-11T23:00:00.000Z", "warn", "inside range", "gateway"),
      tslogLine("2026-08-12T01:00:00.000Z", "error", "too new", "gateway"),
    ];

    const { payload, readRecentLines } = await runQuery(recentLines(lines), {
      level: "warn",
      since: "1d",
      until: "12h",
    });

    expect(readRecentLines).toHaveBeenCalledWith({
      sinceMs: Date.parse("2026-08-11T12:00:00.000Z"),
      untilMs: Date.parse("2026-08-12T00:00:00.000Z"),
      maxBytes: 200_000_000,
      maxLines: 20_000,
      selectLine: expect.any(Function),
    });
    expect(payload).toMatchObject({
      since: "2026-08-11T12:00:00.000Z",
      until: "2026-08-12T00:00:00.000Z",
      totalMatched: 1,
      returned: 1,
    });
    expect(payload.entries[0]?.message).toContain("inside range");
  });

  it("rejects a reversed or empty historical range", async () => {
    const { response } = await runQuery(recentLines([]), {
      since: "12h",
      until: "1d",
    });

    expect(errorDetails(response)).toMatchObject({
      status: "error",
      error: "invalid_time_range",
    });
  });

  it("filters tagged records by component, event, level, and full or prefix ids", async () => {
    const matching = tslogLine(
      "2026-08-12T11:00:00.000Z",
      "warn",
      "[orch] lvl=warn evt=stale-active-run job=474d0ec4 run=aabbccdd task=11223344 pending=2",
    );
    const lines = [
      tslogLine("2026-08-12T10:45:00.000Z", "warn", "Gateway is draining", "gateway"),
      matching,
      tslogLine(
        "2026-08-12T11:15:00.000Z",
        "error",
        "[orch] lvl=error evt=resume-dispatched job=474d0ec4 run=aabbccdd task=11223344",
      ),
      tslogLine(
        "2026-08-12T11:30:00.000Z",
        "warn",
        "[orch] lvl=warn evt=stale-active-run job=deadbeef run=aabbccdd task=11223344",
      ),
    ];

    const { payload } = await runQuery(recentLines(lines), {
      component: "orch",
      evt: "stale-active-run",
      job: "474d0ec4-1234-5678-9abc-def012345678",
      run: "aabbccdd",
      task: "11223344-more-id-text",
      level: "warn",
    });

    expect(payload.totalMatched).toBe(1);
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]).toMatchObject({
      component: "orch",
      evt: "stale-active-run",
      job: "474d0ec4",
      run: "aabbccdd",
      task: "11223344",
      level: "warn",
    });
  });

  it("finds a subsystem logger's events by event, and by subsystem or a whole part of its path", async () => {
    const time = "2026-08-12T11:00:00.000Z";
    const lines = [
      tslogLine(time, "info", "evt=compaction_idle_check outcome=skipped session=chat-1", "compaction/idle"),
      tslogLine(time, "warn", "[compaction] evt=checkpoint-refused reason=stale", "agents"),
      tslogLine(time, "info", "compaction idle timer armed", "compaction/idle"),
      tslogLine(time, "info", "evt=other_check outcome=skipped", "compaction-report"),
    ];

    const byEvent = await runQuery(recentLines(lines), { evt: "compaction_idle_check" });
    expect(byEvent.payload.entries).toHaveLength(1);
    expect(byEvent.payload.entries[0]).toMatchObject({
      subsystem: "compaction/idle",
      evt: "compaction_idle_check",
      level: "info",
      session: "chat-1",
      fields: { outcome: "skipped" },
    });

    const named = await runQuery(recentLines(lines), { evt: "checkpoint-refused" });
    expect(named.payload.entries[0]).toMatchObject({ component: "compaction", level: "warn" });

    const whole = await runQuery(recentLines(lines), { component: "compaction/idle" });
    expect(whole.payload.totalMatched).toBe(2);
    // A part of the path matches, and a name that only starts with it does not.
    const part = await runQuery(recentLines(lines), { component: "compaction" });
    expect(part.payload.totalMatched).toBe(3);
    expect(JSON.stringify(part.payload.entries)).not.toContain("compaction-report");
  });

  it("finds an event logged as a fields object, and keeps its message", async () => {
    const time = "2026-08-12T11:00:00.000Z";
    const context = JSON.stringify({ subsystem: "agents/pins" });
    const line = {
      time,
      line: JSON.stringify({
        time,
        0: context,
        1: { evt: "pins-inherited", count: 2, skipped: null },
        2: "pins copied to the new chat",
        _meta: { name: context, logLevelName: "INFO", date: time },
      }),
    };

    const { payload } = await runQuery(recentLines([line]), { evt: "pins-inherited" });
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]).toMatchObject({ evt: "pins-inherited", fields: { count: "2" } });
    expect(payload.entries[0].fields).not.toHaveProperty("skipped");
    expect(payload.entries[0].message).toContain("pins copied to the new chat");
  });

  it("skips malformed outer records without losing valid tagged lines", async () => {
    const valid = tslogLine(
      "2026-08-12T11:00:00.000Z",
      "warn",
      "[orch] lvl=warn evt=idle-coordinator job=474d0ec4",
    );
    const lines: RecentLine[] = [
      { time: "2026-08-12T10:58:00.000Z", line: "{not json" },
      { time: "2026-08-12T10:59:00.000Z", line: JSON.stringify({ time: "2026-08-12T10:59:00.000Z" }) },
      valid,
    ];

    const { payload } = await runQuery(recentLines(lines), { evt: "idle-coordinator" });

    expect(payload.totalMatched).toBe(1);
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]).toMatchObject({ evt: "idle-coordinator", job: "474d0ec4" });
  });

  it("returns the standard structured tool error when no log source is available", async () => {
    const unavailable = recentLines([], {
      available: false,
      filesScanned: 0,
      candidateFiles: 0,
    });

    const { response, payload } = await runQuery(unavailable, { level: "warn" });

    expect(errorDetails(response)).toMatchObject({
      status: "error",
      error: "logs_unavailable",
    });
    expect(payload).toEqual(errorDetails(response));
  });

  it("reports incomplete results when the bounded source scan truncates or has read errors", async () => {
    const result = recentLines([
      tslogLine(
        "2026-08-12T11:00:00.000Z",
        "warn",
        "[orch] lvl=warn evt=stale-active-run job=474d0ec4",
      ),
    ], {
      scannedBytes: 65_536,
      filesScanned: 2,
      candidateFiles: 4,
      scanTruncated: true,
      readErrors: 1,
    });

    const { payload } = await runQuery(result);

    expect(payload).toMatchObject({
      complete: false,
      truncated: true,
      scan: {
        scannedBytes: 65_536,
        filesScanned: 2,
        candidateFiles: 4,
        readErrors: 1,
        truncated: true,
      },
    });
  });

  it("caps the requested limit and bounds the serialized response", async () => {
    const lines = Array.from({ length: 550 }, (_, index) => tslogLine(
      "2026-08-12T11:00:00.000Z",
      "warn",
      `[orch] lvl=warn evt=noisy-tick sequence=${index} detail=${"x".repeat(2_000)}`,
    ));

    const { response, payload } = await runQuery(recentLines(lines), { limit: 10_000 });

    expect(payload.totalMatched).toBe(550);
    expect(payload.returned).toBeLessThanOrEqual(500);
    expect(payload.entries).toHaveLength(payload.returned);
    expect(payload).toMatchObject({ complete: false, truncated: true });
    expect(Buffer.byteLength(response.content[0]!.text, "utf8")).toBeLessThanOrEqual(256 * 1024);
  });
});

describe("logs_query scan budget", () => {
  it("asks for a budget that can reach a recent window, and says where the cap cut the read", async () => {
    // 0.3.230 shakedown, abnormality 11: on a busy tenant every by-job and
    // by-event query hit the 2 MB cap with `rangeStartReached: false`, a few
    // minutes into a window it could not see the rest of, while a since of
    // three hours on the same file was already allowed 200 MB.
    const lines = [
      tslogLine("2026-08-12T11:40:00.000Z", "info", "[orch] lvl=info evt=resume-dispatched job=474d0ec4"),
      tslogLine("2026-08-12T11:50:00.000Z", "info", "[orch] lvl=info evt=resume-dispatched job=474d0ec4"),
    ];
    const cut = await runQuery(recentLines(lines, { rangeStartReached: false, scanTruncated: true }), {
      since: "1h",
      job: "474d0ec4",
    });
    const request = cut.readRecentLines.mock.calls[0]![0] as { maxBytes: number };
    expect(request.maxBytes).toBeGreaterThanOrEqual(32_000_000);
    expect(cut.payload.complete).toBe(false);
    expect(cut.payload.scan.rangeStartReached).toBe(false);
    expect(cut.payload.scan.budgetBytes).toBe(request.maxBytes);
    expect(cut.payload.scan.reachedBackTo).toBe("2026-08-12T11:40:00.000Z");
    expect(cut.payload.note).toContain("2026-08-12T11:40:00.000Z");
    expect(cut.payload.note).toContain("2026-08-12T11:00:00.000Z");
    expect(cut.payload.note).toMatch(/until/);

    // Control: a scan that reached its start carries no note.
    const whole = await runQuery(recentLines(lines), { since: "1h", job: "474d0ec4" });
    expect(whole.payload.complete).toBe(true);
    expect(whole.payload.note).toBeUndefined();
    expect(whole.payload.scan.reachedBackTo).toBe("2026-08-12T11:40:00.000Z");
  });

  it("still names the cut when the budget ran out before any record in the window was parsed", async () => {
    const empty = await runQuery(recentLines([], { rangeStartReached: false, scanTruncated: true }), { since: "30m" });
    expect(empty.payload.scan.reachedBackTo).toBeNull();
    expect(empty.payload.note).toMatch(/before any record/);
  });

  it("says the log begins there, and blames no limit, when the window starts before the log's first record", async () => {
    // 0.3.231 tenant read, abnormality A1: `since: "30m"` on a ten-minute-old
    // pod stopped at the pod's first record with 1.3 MB of the 32 MB budget and
    // 1,866 of the 20,000 records spent, and the note blamed the budget or the
    // cap. Nothing was cut: the one candidate file starts at this boot.
    const lines = [
      tslogLine("2026-08-12T11:50:00.000Z", "info", "[orch] lvl=info evt=resume-dispatched job=474d0ec4"),
      tslogLine("2026-08-12T11:55:00.000Z", "info", "[orch] lvl=info evt=tick-complete job=474d0ec4"),
    ];
    const { payload } = await runQuery(
      recentLines(lines, {
        rangeStartReached: false,
        scanTruncated: false,
        readErrors: 0,
        candidateFiles: 1,
        filesScanned: 1,
        scannedBytes: 1_332_018,
      }),
      { since: "30m", job: "474d0ec4" },
    );

    expect(payload.scan.rangeStartReached).toBe(false);
    expect(payload.scan.truncated).toBe(false);
    expect(payload.note).toContain("reached the start of the log source at 2026-08-12T11:50:00.000Z");
    expect(payload.note).toContain("the log begins there");
    expect(payload.note).toContain("did not cut this read");
    expect(payload.note).not.toMatch(/ran out first|were both reached/);
    expect(payload.note).not.toMatch(/set until/);
  });

  it("names the read budget alone when the budget was spent", async () => {
    const lines = [tslogLine("2026-08-12T11:50:00.000Z", "info", "[orch] lvl=info evt=tick-complete job=474d0ec4")];
    const { payload } = await runQuery(
      recentLines(lines, {
        rangeStartReached: false,
        scanTruncated: true,
        scannedBytes: 32_000_000,
      }),
      { since: "30m", job: "474d0ec4" },
    );

    expect(payload.note).toContain("the 32 MB read budget ran out first");
    expect(payload.note).not.toContain("20000 record cap");
    expect(payload.note).toContain("set until to 2026-08-12T11:50:00.000Z");
  });

  it("names the record cap alone when the cap was spent", async () => {
    const lines = Array.from({ length: 20_000 }, (_unused, index) =>
      tslogLine(
        new Date(Date.parse("2026-08-12T11:40:00.000Z") + index).toISOString(),
        "info",
        "[orch] lvl=info evt=tick-complete job=474d0ec4",
      ));
    const { payload } = await runQuery(
      recentLines(lines, { rangeStartReached: false, scanTruncated: true, scannedBytes: 4_000_000 }),
      { since: "30m", job: "474d0ec4" },
    );

    expect(payload.note).toContain("the 20000 record cap ran out first");
    expect(payload.note).not.toContain("MB read budget ran out");
  });
});

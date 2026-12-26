import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reportSystemUsage, setSystemUsageSink } from "../../agents/usage-sink.js";
import { redactIdentifier } from "../../logging/redact-identifier.js";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "./database.js";
import { listUsageEvents, listUsageRollups, meteringChangedAt } from "./store.js";
import { installSystemUsageRecording } from "./system-usage.js";

// Compaction bills a provider and writes no transcript message, so before this
// its spend appeared nowhere. The seam lives in agents/ and must stay inert
// when nothing installed it -- a compaction in a test or CLI host cannot be
// allowed to fail on accounting.

const DAY_MS = 24 * 60 * 60 * 1000;

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "usage-system-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
});

afterEach(() => {
  setSystemUsageSink(null);
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("system model call recording", () => {
  it("records a reported compaction call under its own source, named by purpose", () => {
    installSystemUsageRecording();

    reportSystemUsage({
      purpose: "compaction",
      model: "claude-haiku-4-5-20251001",
      inputTokens: 120_000,
      outputTokens: 2_000,
      costUsd: 0.09,
    });

    expect(listUsageRollups({ startMs: Date.now() - DAY_MS, endMs: Date.now(), source: "system-call" })).toMatchObject([
      {
        source: "system-call",
        subjectId: "compaction",
        model: "claude-haiku-4-5-20251001",
        calls: 1,
        inputTokens: 120_000,
        costUsd: 0.09,
      },
    ]);
  });

  it("records the account that served a call hashed, and none when it isn't known", () => {
    installSystemUsageRecording();

    const call = { purpose: "reading PDFs", model: "fixture-flagship", inputTokens: 1, outputTokens: 1 };
    reportSystemUsage({ ...call, accountProfileId: "anthropic:work" });
    reportSystemUsage(call);

    const rows = getUsageDb().prepare("SELECT subject_id, account_ref FROM usage_events ORDER BY id").all();
    expect(rows).toEqual([
      { subject_id: "reading PDFs", account_ref: redactIdentifier("anthropic:work") },
      { subject_id: "reading PDFs", account_ref: null },
    ]);
  });

  it("ties a call made for a session to that session's key, and leaves one made for none without", () => {
    installSystemUsageRecording();

    reportSystemUsage({
      purpose: "compaction",
      model: "fixture-flagship",
      inputTokens: 1_844,
      outputTokens: 12_373,
      cacheReadTokens: 697_766,
      cacheWriteTokens: 0,
      sessionKey: "agent:main:aa:chat",
    });
    reportSystemUsage({ purpose: "compaction", model: "fixture-flagship", inputTokens: 1, outputTokens: 1 });

    const { events } = listUsageEvents({ source: "system-call" });
    expect(events).toHaveLength(2);
    expect(events.filter((event) => event.sessionKey === null)).toHaveLength(1);
    expect(events.filter((event) => event.sessionKey === "agent:main:aa:chat")).toMatchObject([
      { subjectId: "compaction", inputTokens: 1_844, outputTokens: 12_373, cacheReadTokens: 697_766 },
    ]);
  });

  it("is a no-op when no sink is installed, never an error", () => {
    expect(() =>
      reportSystemUsage({ purpose: "compaction", model: "x", inputTokens: 1, outputTokens: 1 }),
    ).not.toThrow();
    expect(listUsageRollups({ startMs: Date.now() - DAY_MS, endMs: Date.now(), source: "system-call" })).toEqual([]);
  });

  it("swallows a sink failure rather than failing the work being metered", () => {
    setSystemUsageSink(() => {
      throw new Error("db on fire");
    });

    expect(() =>
      reportSystemUsage({ purpose: "compaction", model: "x", inputTokens: 1, outputTokens: 1 }),
    ).not.toThrow();
  });

  it("stamps when metering changed, once, so the chart can mark the boundary", () => {
    const stamp = meteringChangedAt();
    expect(stamp).toBeGreaterThan(0);

    // Reopening must not move the stamp: it marks the upgrade, not the boot.
    closeUsageDb();
    expect(meteringChangedAt()).toBe(stamp);
  });
});

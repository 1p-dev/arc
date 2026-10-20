/**
 * A confirmed command that runs leaves one log line (the class, a summary of
 * the targets, the reason; never what the files held) and one visible
 * `exec-confirmed` entry in its chat (operator ruling 2026-10-20).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";

const delivered = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));

vi.mock("./record.runtime.js", () => ({
  deliverPassiveSystemEntry: vi.fn(async (entry: Record<string, unknown>) => {
    delivered.entries.push(entry);
    return "appended";
  }),
}));

const { EXEC_CONFIRMED_RUN_EVENT, recordConfirmedRun } = await import("./record.js");

let logDirectory: string;
let unregister: () => void;
const records: string[] = [];

const RUN = {
  classId: "recursive-force-delete" as const,
  classLabel: "recursive forced delete",
  command: "rm -rf build dist",
  cwd: "/work/space",
  reason: "clearing both outputs before a clean build",
  targets: ["/work/space/build", "/work/space/dist"],
  unresolvedCount: 0,
  sessionKey: "agent:main:main",
  runId: "run-1",
  stillAsConfirmed: async () => true,
};

describe("the record of a confirmed command", () => {
  beforeAll(() => {
    logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-exec-confirm-log-"));
    setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
    unregister = registerLogTransport((record) => {
      records.push(JSON.stringify(record));
    });
  });

  afterAll(() => {
    unregister();
    resetLogger();
    fs.rmSync(logDirectory, { recursive: true, force: true });
  });

  beforeEach(() => {
    records.length = 0;
    delivered.entries.length = 0;
  });

  it("logs the class, the targets and the reason, once", async () => {
    await recordConfirmedRun(RUN);

    const lines = records.filter((record) => record.includes(EXEC_CONFIRMED_RUN_EVENT));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("recursive-force-delete");
    expect(lines[0]).toContain("/work/space/build and 1 more");
    expect(lines[0]).toContain("clearing both outputs before a clean build");
    expect(lines[0]).toContain("agent:main:main");
  });

  it("writes a visible exec-confirmed entry in the run's chat, with the reason", async () => {
    await recordConfirmedRun(RUN);

    expect(delivered.entries).toHaveLength(1);
    expect(delivered.entries[0]).toMatchObject({
      sessionKey: "agent:main:main",
      type: "exec-confirmed",
      data: { classId: "recursive-force-delete", command: "rm -rf build dist", reason: RUN.reason, targetCount: 2 },
    });
    expect(String(delivered.entries[0]?.text)).toContain("Reason: clearing both outputs");
  });

  // Security review, 2026-10-20: the reason is the agent's own text, so it
  // reaches the log and the chat as one plain, capped line.
  it("logs and shows the reason as one plain line, with no control characters, capped", async () => {
    await recordConfirmedRun({
      ...RUN,
      reason: `first line\nsecond line\u001b[31m red\u202e reversed\r\n${"long ".repeat(200)}`,
    });

    const line = records.find((record) => record.includes(EXEC_CONFIRMED_RUN_EVENT)) ?? "";
    expect(line).toContain("first line second line [31m red reversed");
    // The record is JSON, so a raw control character would show escaped.
    expect(line).not.toMatch(/\\n|\\r|\\u001b|\\u202e/u);
    expect(["\u001b", "\u202e"].some((raw) => line.includes(raw))).toBe(false);
    const reason = String((delivered.entries[0]?.data as { reason?: unknown } | undefined)?.reason);
    expect(reason).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(reason.length).toBeLessThanOrEqual(200);
  });

  it("still logs, and writes no entry, for a run with no chat", async () => {
    await recordConfirmedRun({ ...RUN, sessionKey: "" });

    expect(records.filter((record) => record.includes(EXEC_CONFIRMED_RUN_EVENT))).toHaveLength(1);
    expect(delivered.entries).toHaveLength(0);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { assertToolArguments } from "../agents/tools/tool-arguments.js";
import { toolErrorResultFromThrown } from "../agents/tools/tool-error-result.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { JOURNAL_LIMITS } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { createJournalHandlers } from "./rpc.js";

/**
 * Message content never reaches a log (runtime/AGENTS.md; the logging skill).
 * A journal note, a path and a search are an agent's free text: they are
 * written and read here through the tool, its error boundary and the gateway
 * methods, with every runtime log record captured at trace level, and the
 * marker they carry must appear in none of them. The control proves the
 * capture hears the journal's own logger.
 */

const MARKER = "zq-journal-content-marker";
const records: string[] = [];
let unregister: () => void = () => undefined;
let directory = "";

beforeAll(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-log-privacy-"));
  setLoggerOverride({ level: "trace", file: path.join(directory, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregister();
  resetLogger();
  fs.rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
});

async function throughTheBoundary(
  run: () => Promise<unknown>,
  params: Record<string, unknown>,
  tool: ReturnType<typeof createJournalTool>,
) {
  try {
    assertToolArguments(tool, params);
    await run();
  } catch (error) {
    toolErrorResultFromThrown({ toolName: tool.name, error });
  }
}

describe("the journal keeps its content out of the log", () => {
  it("the capture hears the journal's logger (the control)", () => {
    createSubsystemLogger("journal").info(`evt=journal-control ${MARKER}`);
    expect(records.join("\n")).toContain(MARKER);
  });

  it("no note, path or search reaches a log line, written, read or refused", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
    const calls: Array<Record<string, unknown>> = [
      { action: "write", status: "active", note: `fine ${MARKER}`, files: [`src/${MARKER}.ts`], taskId: MARKER },
      { action: "write", note: `no status ${MARKER}` },
      { action: "write", status: "active", note: `bad\u0000${MARKER}` },
      { action: "write", status: "active", note: "x".repeat(2_000) + MARKER },
      { action: "write", status: "active", note: "x".repeat(JOURNAL_LIMITS.noteInputChars) + MARKER },
      { action: "write", status: "active", note: "x", files: [`a\u001b${MARKER}`] },
      { action: "write", status: "active", note: `who ${MARKER}`, who: MARKER },
      { action: "read", text: MARKER, file: `${MARKER}.ts`, who: MARKER, taskId: MARKER },
      { action: "read", cursor: MARKER },
      { action: "read", since: MARKER },
    ];
    for (const [index, params] of calls.entries()) {
      await throughTheBoundary(() => tool.execute(`call-${index}`, params), params, tool);
    }
    const handlers = createJournalHandlers(() => deps);
    const respond = () => undefined;
    for (const params of [
      { sessionKey: ARC.worker2.sessionKey, status: "blocked", note: MARKER, files: [MARKER] },
      { sessionKey: ARC.worker2.sessionKey, note: MARKER },
      { sessionKey: ARC.worker2.sessionKey, status: "active", note: MARKER, [MARKER]: 1 },
    ]) {
      await handlers["journal.append"]?.({ params, respond } as never);
    }
    await handlers["journal.query"]?.({ params: { text: MARKER, cursor: MARKER }, respond } as never);

    expect(records.length).toBeGreaterThan(0);
    expect(records.filter((record) => record.includes(MARKER))).toEqual([]);
  });
});

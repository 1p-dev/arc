import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import type { JournalServiceDeps } from "../../journal/service.js";
import { SESSION_JOURNAL_TOOL } from "../../mcp-server/tools/session-arc.js";
import { createJournalTool, JOURNAL_TOOL_DESCRIPTION } from "./journal-tool.js";
import { assertToolArguments } from "./tool-arguments.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * `journal`'s headline through the tool's public surface: the argument
 * check, then execute; and the harness's `journal` on the Player One MCP
 * takes the same argument.
 */

function setup() {
  const deps: JournalServiceDeps = arcServiceDeps(memoryJournal().store, () => Date.parse("2026-11-23T21:00:00Z"));
  let calls = 0;
  async function run(params: Record<string, unknown>) {
    const journal = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
    assertToolArguments(journal, params);
    calls += 1;
    const result = (await journal.execute(`call-${calls}`, params)) as { content: Array<{ text: string }> };
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }
  return { run };
}

const WRITE = {
  action: "write",
  kind: "status",
  scale: "task",
  urgency: "routine",
  taskId: fixtureTask(),
  note: "working",
};

describe("the journal tool's headline", () => {
  it("writes a headline and reads it back on the entry", async () => {
    const { run } = setup();
    await run({ ...WRITE, status: "active", headline: "Delete guard fix ready for review" });
    const read = await run({ action: "read" });
    expect(read.entries).toEqual([expect.objectContaining({ headline: "Delete guard fix ready for review" })]);
  });

  it("says when a headline was cut", async () => {
    const { run } = setup();
    expect(await run({ ...WRITE, status: "active", headline: "q".repeat(70) })).toMatchObject({
      written: true,
      warning: expect.stringMatching(/headline/),
    });
  });

  it("refuses a headline on a read", async () => {
    const { run } = setup();
    await expect(run({ action: "read", headline: "a" })).rejects.toThrow(/read does not take headline/);
  });

  it("asks for a headline in its description", () => {
    expect(JOURNAL_TOOL_DESCRIPTION).toMatch(/headline/);
  });

  it("the harness's journal on the MCP takes the headline too", () => {
    expect(SESSION_JOURNAL_TOOL.inputSchema).toHaveProperty("headline");
  });
});

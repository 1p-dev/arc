import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import type { JournalServiceDeps } from "../../journal/service.js";
import { SESSION_JOURNAL_TOOL } from "../../mcp-server/tools/session-arc.js";
import { createJournalTool, JOURNAL_TOOL_DESCRIPTION, JournalInput } from "./journal-tool.js";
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

  it("strips a UUID or hash from a headline, succeeds, and returns a warning", async () => {
    const { run } = setup();
    const res = await run({
      ...WRITE,
      status: "blocked",
      headline: "Waiting on runner 550e8400-e29b-41d4-a716-446655440000 check 76c4b981e2",
    });
    expect(res).toMatchObject({
      written: true,
      warning: expect.stringMatching(/stripped/i),
    });
    const read = await run({ action: "read" });
    expect(read.entries).toEqual([expect.objectContaining({ headline: "Waiting on runner check" })]);
  });

  it("refuses a headline on a read", async () => {
    const { run } = setup();
    await expect(run({ action: "read", headline: "a" })).rejects.toThrow(/read does not take headline/);
  });

  it("asks for a headline in its description and states the plain-word rule on the headline field", () => {
    expect(JOURNAL_TOOL_DESCRIPTION).toMatch(/headline/);
    const expected =
      "What happened to the work, in plain words, at most 60 characters; no ids, PR numbers, hashes, hosts or paths.";
    expect(JournalInput.properties.headline.description).toBe(expected);
    const mcpSchema = z.toJSONSchema(z.object(SESSION_JOURNAL_TOOL.inputSchema)) as {
      properties?: { headline?: { description?: string } };
    };
    expect(mcpSchema.properties?.headline?.description).toBe(expected);
  });

  it("the harness's journal on the MCP takes the headline too", () => {
    expect(SESSION_JOURNAL_TOOL.inputSchema).toHaveProperty("headline");
  });
});

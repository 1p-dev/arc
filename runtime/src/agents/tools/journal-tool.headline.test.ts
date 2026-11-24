import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import type { JournalServiceDeps } from "../../journal/service.js";
import { SESSION_JOURNAL_TOOL } from "../../mcp-server/tools/session-arc.js";
import { createJournalTool, JOURNAL_TOOL_DESCRIPTION } from "./journal-tool.js";
import { assertToolArguments } from "./tool-arguments.js";

/**
 * `journal`'s headline and a waiting entry's answer choices through the
 * tool's public surface: the argument check, then execute; and the harness's
 * `journal` on the Player One MCP takes the same arguments.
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

const WRITE = { action: "write", kind: "status", scale: "task", urgency: "routine", note: "working" };

describe("the journal tool's headline and choices", () => {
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

  it("writes a waiting entry's choices and reads them back", async () => {
    const { run } = setup();
    await run({
      ...WRITE,
      status: "waiting",
      urgency: "major",
      headline: "Waits on Frank: merge #178",
      options: ["Merge", "Hold"],
      recommendation: "Merge",
      default: "Hold",
      defaultBy: "2026-11-23T23:30:00+01:00",
    });
    const read = await run({ action: "read" });
    expect(read.entries).toEqual([
      expect.objectContaining({
        options: ["Merge", "Hold"],
        recommendation: "Merge",
        default: "Hold",
        defaultBy: "2026-11-23T23:30:00+01:00",
      }),
    ]);
  });

  it("refuses choices on a read", async () => {
    const { run } = setup();
    await expect(run({ action: "read", options: ["a"] })).rejects.toThrow(/read does not take options/);
  });

  it("asks for a headline in its description", () => {
    expect(JOURNAL_TOOL_DESCRIPTION).toMatch(/headline/);
  });

  it("promises nothing the runtime does not keep, and leaves the choices to their parameters (#188 review, P3)", () => {
    expect(JOURNAL_TOOL_DESCRIPTION).not.toMatch(/one tap/);
    expect(JOURNAL_TOOL_DESCRIPTION).not.toMatch(/recommendation/);
  });

  it("the harness's journal on the MCP takes the same new arguments", () => {
    for (const name of ["headline", "options", "recommendation", "default", "defaultBy"]) {
      expect(SESSION_JOURNAL_TOOL.inputSchema).toHaveProperty(name);
    }
  });
});

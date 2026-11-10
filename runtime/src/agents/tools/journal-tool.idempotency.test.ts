import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import { createJournalTool } from "./journal-tool.js";

/**
 * A provider may number tool calls per response (`call_0`), so a call id is
 * not unique within a session (review of lane C, finding 2). The duplicate
 * key is the call id AND the entry's fields: a replay of one call writes once,
 * and a new status sent under a reused id is a new entry.
 */

function setup() {
  const deps = arcServiceDeps(memoryJournal().store);
  const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
  const call = async (id: string, params: Record<string, unknown>) =>
    JSON.parse(((await tool.execute(id, params)) as { content: Array<{ text: string }> }).content[0].text) as Record<
      string,
      unknown
    >;
  return { call };
}

describe("the journal's duplicate key", () => {
  it("a new entry sent under a call id used before is written, not taken for a repeat", async () => {
    const { call } = setup();
    expect(await call("call_0", { action: "write", status: "active", note: "Starting the build" })).not.toHaveProperty(
      "duplicate",
    );
    expect(await call("call_0", { action: "write", status: "completed", note: "Build done" })).not.toHaveProperty(
      "duplicate",
    );
    const read = await call("call_1", { action: "read" });
    expect((read.entries as Array<{ note: string }>).map((entry) => entry.note)).toEqual([
      "Build done",
      "Starting the build",
    ]);
  });

  it("the same entry replayed under its own call id is written once", async () => {
    const { call } = setup();
    const params = { action: "write", status: "active", note: "Once", files: ["a.ts"], taskId: "t-1" };
    const first = await call("call_7", params);
    const again = await call("call_7", params);
    expect(again).toMatchObject({ duplicate: true, id: first.id });
  });
});

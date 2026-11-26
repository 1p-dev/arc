import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "../../journal/journal.test-helpers.js";
import { createJournalTool } from "./journal-tool.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * A provider may number tool calls per response (`call_0`), so a call id is
 * not unique within a session (review of lane C, finding 2). The duplicate
 * key is the call id AND the entry's fields, and the run id when the tool has
 * one: a replay of one call writes once, and a new status sent under a reused
 * id is a new entry. An identical note minutes later ("still waiting on X",
 * which the plan asks for) is new too: a write is a repeat only within a
 * minute of the row it matches (re-review of lane C, finding 2).
 */

function setup(runId?: string) {
  let clock = Date.parse("2026-11-10T09:00:00Z");
  const deps = arcServiceDeps(memoryJournal().store, () => clock);
  const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey, runId }, () => deps);
  const call = async (id: string, params: Record<string, unknown>) =>
    JSON.parse(((await tool.execute(id, params)) as { content: Array<{ text: string }> }).content[0].text) as Record<
      string,
      unknown
    >;
  const advance = (ms: number) => {
    clock += ms;
  };
  return { call, advance };
}

describe("the journal's duplicate key", () => {
  it("a new entry sent under a call id used before is written, not taken for a repeat", async () => {
    const { call } = setup();
    expect(
      await call("call_0", {
        action: "write",
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "Starting the build",
      }),
    ).not.toHaveProperty("duplicate");
    expect(
      await call("call_0", {
        action: "write",
        kind: "status",
        scale: "task",
        urgency: "routine",
        status: "completed",
        note: "Build done",
      }),
    ).not.toHaveProperty("duplicate");
    const read = await call("call_1", { action: "read" });
    expect((read.entries as Array<{ note: string }>).map((entry) => entry.note)).toEqual([
      "Build done",
      "Starting the build",
    ]);
  });

  it("the same entry replayed under its own call id within seconds is written once", async () => {
    const { call, advance } = setup();
    const params = {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      status: "active",
      note: "Once",
      files: ["a.ts"],
      taskId: "t-1",
    };
    const first = await call("call_7", params);
    advance(5_000);
    const again = await call("call_7", params);
    expect(again).toMatchObject({ duplicate: true, id: first.id });
  });

  it("an identical note under the same call id minutes later is a new entry: both are stored", async () => {
    const { call, advance } = setup();
    const params = {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      taskId: fixtureTask(),
      status: "waiting",
      note: "Still waiting on the review",
    };
    const first = await call("call_0", params);
    advance(5 * 60_000);
    const later = await call("call_0", params);
    expect(later).not.toHaveProperty("duplicate");
    expect(later.id).not.toBe(first.id);
    advance(5 * 60_000);
    const third = await call("call_0", params);
    expect(third).not.toHaveProperty("duplicate");
    // One task's three entries: a read keeps its latest only, so the history shows all three.
    const read = await call("call_1", { action: "read", history: true });
    expect((read.entries as unknown[]).length).toBe(3);
  });

  it("the same call id in another run is another call, even within seconds", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => Date.parse("2026-11-10T09:00:00Z"));
    const params = {
      action: "write",
      kind: "status",
      scale: "task",
      urgency: "routine",
      taskId: fixtureTask(),
      status: "waiting",
      note: "Still waiting on the review",
    };
    const inRun = (runId: string) =>
      createJournalTool({ sessionKey: ARC.worker1.sessionKey, runId }, () => deps).execute("call_0", params);
    const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text;
    expect(text(await inRun("run-a"))).not.toContain("duplicate");
    expect(text(await inRun("run-a"))).toContain("duplicate");
    expect(text(await inRun("run-b"))).not.toContain("duplicate");
  });
});

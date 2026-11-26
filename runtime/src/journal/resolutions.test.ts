import { describe, expect, it } from "vitest";
import { parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { parseJournalRead } from "./read-filters.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * The journal at different resolutions (Frank, 2026-11-13): an entry has a
 * kind (status or event), a scale (step, task, milestone or goal) and an
 * urgency (routine, notable, major or emergency), all required on a write
 * (2026-11-10: a session gets an error if it leaves a field out), and a read
 * narrows by kind, by a minimum scale and by a minimum urgency, with the
 * existing filters.
 */

const WRITE = {
  kind: "status",
  scale: "task",
  urgency: "routine",
  taskId: fixtureTask(),
  status: "active",
  note: "working",
} as const;

describe("writing the new fields", () => {
  it.each(["kind", "scale", "urgency"] as const)("refuses a write that leaves out %s, naming it", (field) => {
    const raw: Record<string, unknown> = { ...WRITE };
    delete raw[field];
    expect(parseJournalWrite(raw)).toMatchObject({ ok: false, field });
  });

  it.each([
    ["kind", "note"],
    ["scale", "epic"],
    ["urgency", "urgent"],
  ])("refuses a %s it does not know, naming the field and not repeating the value", (field, value) => {
    const parsed = parseJournalWrite({ ...WRITE, [field]: value });
    expect(parsed).toMatchObject({ ok: false, field });
    expect(JSON.stringify(parsed)).not.toContain(value);
  });

  it("takes every value of each", () => {
    for (const kind of ["status", "event"]) {
      for (const scale of ["step", "task", "milestone", "goal"]) {
        for (const urgency of ["routine", "notable", "major", "emergency"]) {
          expect(parseJournalWrite({ ...WRITE, kind, scale, urgency })).toMatchObject({
            ok: true,
            value: { kind, scale, urgency },
          });
        }
      }
    }
  });

  it("requires a status for an event too: no field is filled in silently", () => {
    expect(parseJournalWrite({ ...WRITE, status: undefined })).toMatchObject({ ok: false, field: "status" });
    expect(parseJournalWrite({ ...WRITE, kind: "event", status: undefined })).toMatchObject({
      ok: false,
      field: "status",
    });
  });

  it("holds an event to one short plain line", () => {
    const event = { ...WRITE, kind: "event" };
    expect(parseJournalWrite({ ...event, note: "Handed the store to w2" })).toMatchObject({ ok: true });
    expect(parseJournalWrite({ ...event, note: "two\nlines" })).toMatchObject({ ok: false, field: "note" });
    // Past its length it is kept, cut to 300 characters (note-trim.test.ts).
    const long = parseJournalWrite({ ...event, note: "x".repeat(301) });
    expect(long.ok && long.value.note).toHaveLength(300);
    // A status entry keeps its longer, multi-line note.
    expect(parseJournalWrite({ ...WRITE, note: `${"x".repeat(400)}\nmore` })).toMatchObject({ ok: true });
  });
});

describe("reading by kind, scale, urgency and arc", () => {
  async function seeded(): Promise<JournalServiceDeps> {
    const deps = arcServiceDeps(memoryJournal().store);
    const put = async (who: { sessionKey: string }, fields: Record<string, unknown>) => {
      const result = await appendJournalEntry(
        { sessionKey: who.sessionKey, raw: { ...WRITE, taskId: fixtureTask(), ...fields }, idemKey: null },
        deps,
      );
      if (!result.ok) {
        throw new Error(result.message);
      }
    };
    await put(ARC.worker1, { note: "step", scale: "step" });
    await put(ARC.worker1, { note: "task", scale: "task", status: "blocked", urgency: "notable" });
    await put(ARC.worker2, { note: "ms event", kind: "event", scale: "milestone", urgency: "major" });
    await put(ARC.manager, { note: "goal event", kind: "event", scale: "goal", urgency: "emergency" });
    await put(ARC.main, { note: "main goal", scale: "goal" });
    await put(ARC.stranger, { note: "other arc", scale: "goal", urgency: "major" });
    return deps;
  }
  const notes = (deps: JournalServiceDeps, raw: Record<string, unknown>, reader: string | null = null) => {
    const result = queryJournal({ readerSessionKey: reader, raw, maxBytes: 1_000_000 }, deps);
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result.page.entries.map((entry) => entry.note).toSorted();
  };

  it("stores and returns the fields, and the arc the writer belongs to", async () => {
    const deps = await seeded();
    const result = queryJournal({ readerSessionKey: null, raw: { text: "ms event" }, maxBytes: 100_000 }, deps);
    expect(result.ok && result.page.entries[0]).toMatchObject({
      kind: "event",
      scale: "milestone",
      urgency: "major",
      arc: ARC.worker2.arc,
    });
  });

  it("kind keeps one kind", async () => {
    const deps = await seeded();
    expect(notes(deps, { kind: "event" })).toEqual(["goal event", "ms event"]);
    expect(notes(deps, { kind: "status" })).toHaveLength(4);
  });

  it("minScale shows that scale and everything above it: goal is the board view, step shows all", async () => {
    const deps = await seeded();
    expect(notes(deps, { minScale: "goal" })).toEqual(["goal event", "main goal", "other arc"]);
    expect(notes(deps, { minScale: "milestone" })).toEqual(["goal event", "main goal", "ms event", "other arc"]);
    expect(notes(deps, { minScale: "task" })).toHaveLength(5);
    expect(notes(deps, { minScale: "step" })).toHaveLength(6);
  });

  it("minUrgency shows that urgency and everything above it", async () => {
    const deps = await seeded();
    expect(notes(deps, { minUrgency: "emergency" })).toEqual(["goal event"]);
    expect(notes(deps, { minUrgency: "major" })).toEqual(["goal event", "ms event", "other arc"]);
    expect(notes(deps, { minUrgency: "notable" })).toEqual(["goal event", "ms event", "other arc", "task"]);
    expect(notes(deps, { minUrgency: "routine" })).toHaveLength(6);
  });

  it("arc keeps one arc, by the identifier entries carry", async () => {
    const deps = await seeded();
    expect(notes(deps, { arc: ARC.stranger.arc })).toEqual(["other arc"]);
    expect(notes(deps, { arc: ARC.main.arc })).toHaveLength(5);
  });

  it("combine with each other and with the existing filters", async () => {
    const deps = await seeded();
    expect(notes(deps, { kind: "event", minScale: "milestone", minUrgency: "emergency" })).toEqual(["goal event"]);
    expect(notes(deps, { minScale: "task", status: "blocked" })).toEqual(["task"]);
    expect(notes(deps, { minScale: "milestone", team: "team-build" })).toEqual(["goal event", "main goal", "ms event"]);
    expect(notes(deps, { minUrgency: "major", text: "event" })).toEqual(["goal event", "ms event"]);
  });

  it("keep to the reader's scope as every read does: nothing becomes visible wider", async () => {
    const deps = await seeded();
    // The manager reads its branch: itself and the workers below it, never main or the stranger.
    expect(notes(deps, { minScale: "step" }, ARC.manager.sessionKey)).toEqual([
      "goal event",
      "ms event",
      "step",
      "task",
    ]);
    // A worker reads only itself.
    expect(notes(deps, { minUrgency: "routine" }, ARC.worker2.sessionKey)).toEqual(["ms event"]);
  });

  it("refuse a value they do not take, naming the field", () => {
    for (const field of ["kind", "minScale", "minUrgency"]) {
      expect(parseJournalRead({ [field]: "nope" }, { nowMs: 0, defaultScope: "all" })).toMatchObject({
        ok: false,
        field,
      });
    }
  });
});

describe("a repeated write", () => {
  it("lands once, and a different kind, scale or urgency is a new entry", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    const write = (fields: Record<string, unknown>) =>
      appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw: { ...WRITE, ...fields }, idemKey: "call-1" }, deps);
    const first = await write({});
    const again = await write({});
    const other = await write({ urgency: "major" });
    expect(first.ok && again.ok && other.ok).toBe(true);
    expect(again).toMatchObject({ duplicate: true });
    expect(other).toMatchObject({ duplicate: false });
  });
});

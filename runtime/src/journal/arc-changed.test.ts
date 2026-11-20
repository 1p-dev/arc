import { afterEach, describe, expect, it } from "vitest";
import { onArcChanged, type ArcChangedPayload } from "../arc-live/events.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, appendRuntimeTaskEvent } from "./service.js";

/**
 * A journal write is announced as `arc.changed` (`arc-live/events.ts`) with
 * the entry, so a page showing the arc live sees it; a replay wrote nothing
 * and is not announced, and neither is a refused write.
 */

const heard: ArcChangedPayload[] = [];
let off: (() => void) | null = null;

afterEach(() => {
  off?.();
  off = null;
  heard.length = 0;
});

function listen() {
  off = onArcChanged((change) => heard.push(change));
}

const FIELDS = {
  kind: "event",
  scale: "task",
  urgency: "notable",
  status: "waiting",
  note: "Which DB?",
  taskId: "T-1",
};

describe("a journal write tells the live arc", () => {
  it("announces the entry it wrote, with its writer's root and divisions", async () => {
    listen();
    const deps = arcServiceDeps(memoryJournal().store, () => 4_200);
    const result = await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw: FIELDS, idemKey: null }, deps);
    expect(result.ok).toBe(true);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      what: "journal",
      sessionKey: ARC.worker1.sessionKey,
      rootKey: ARC.worker1.rootKey,
      divisionIds: ARC.worker1.teams,
      entry: {
        id: result.ok ? result.id : -1,
        at: 4_200,
        kind: "event",
        status: "waiting",
        taskId: "T-1",
        note: "Which DB?",
        runtime: false,
      },
    });
  });

  it("does not announce a replay, which wrote nothing", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw: FIELDS, idemKey: "call-1" }, deps);
    listen();
    const again = await appendJournalEntry(
      { sessionKey: ARC.worker1.sessionKey, raw: FIELDS, idemKey: "call-1" },
      deps,
    );
    expect(again.ok && again.duplicate).toBe(true);
    expect(heard).toEqual([]);
  });

  it("does not announce a refused write", async () => {
    listen();
    const deps = arcServiceDeps(memoryJournal().store);
    await appendJournalEntry({ sessionKey: "agent:main:nobody", raw: FIELDS, idemKey: null }, deps);
    const bad = { ...FIELDS, status: "nope" };
    await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw: bad, idemKey: null }, deps);
    expect(heard).toEqual([]);
  });

  it("announces the runtime's own task row only when it is written", async () => {
    listen();
    const deps = arcServiceDeps(memoryJournal().store);
    const raw = { kind: "event", scale: "task", urgency: "routine", status: "active", note: "started" };
    await appendRuntimeTaskEvent(
      { sessionKey: ARC.worker2.sessionKey, raw, idemKey: null, onlyAfter: () => true },
      deps,
    );
    await appendRuntimeTaskEvent(
      { sessionKey: ARC.worker2.sessionKey, raw, idemKey: null, onlyAfter: () => false },
      deps,
    );
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ what: "journal", sessionKey: ARC.worker2.sessionKey, entry: { runtime: true } });
    expect(heard[0]?.what === "journal" && heard[0].entry.id).toBeUndefined();
  });
});

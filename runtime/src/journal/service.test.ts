import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

function arc(): JournalServiceDeps {
  return arcServiceDeps(memoryJournal().store);
}

async function write(deps: JournalServiceDeps, sessionKey: string, raw: Record<string, unknown>) {
  const result = await appendJournalEntry(
    {
      sessionKey,
      raw: { kind: "status", scale: "task", urgency: "routine", taskId: fixtureTask(), status: "active", ...raw },
      idemKey: null,
    },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

function read(deps: JournalServiceDeps, readerSessionKey: string | null, raw: Record<string, unknown> = {}) {
  const result = queryJournal({ readerSessionKey, raw, maxBytes: 1_000_000 }, deps);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

describe("the journal service", () => {
  it("the writer's identity comes from its session, never from the fields it sent", async () => {
    const deps = arc();
    await appendJournalEntry(
      {
        sessionKey: ARC.worker1.sessionKey,
        raw: {
          kind: "status",
          scale: "task",
          urgency: "routine",
          status: "completed",
          note: "done",
          sessionKey: ARC.stranger.sessionKey,
          managerKey: ARC.stranger.sessionKey,
          rootKey: ARC.stranger.rootKey,
          who: "main",
        },
        idemKey: null,
      },
      deps,
    );
    const [entry] = read(deps, null).page.entries;
    expect(entry).toMatchObject({
      who: "worker-one",
      sessionKey: ARC.worker1.sessionKey,
      managerKey: ARC.manager.sessionKey,
      rootKey: ARC.main.sessionKey,
    });
  });

  it("a write for a session the store does not know is refused", async () => {
    const result = await appendJournalEntry(
      {
        sessionKey: "agent:main:subagent:ghost",
        raw: { kind: "status", scale: "task", urgency: "routine", taskId: fixtureTask(), status: "active", note: "x" },
        idemKey: null,
      },
      arc(),
    );
    expect(result).toMatchObject({ ok: false, code: "unknown_session" });
  });

  it("a write missing a required field is refused by name before anything is read or written", async () => {
    const deps = arc();
    const result = await appendJournalEntry(
      {
        sessionKey: ARC.worker1.sessionKey,
        raw: { kind: "status", scale: "task", urgency: "routine", note: "x" },
        idemKey: null,
      },
      deps,
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_field", field: "status" });
    expect(read(deps, null).page.entries).toEqual([]);
  });

  it("a session reads its own branch by default: itself and everything below it", async () => {
    const deps = arc();
    for (const who of [ARC.main, ARC.manager, ARC.worker1, ARC.worker2, ARC.stranger]) {
      await write(deps, who.sessionKey, { note: `from ${who.who}` });
    }
    const whoOf = (reader: string, raw: Record<string, unknown> = {}) =>
      read(deps, reader, raw)
        .page.entries.map((e) => e.who)
        .toSorted();
    expect(whoOf(ARC.manager.sessionKey)).toEqual(["build-manager", "worker-one", "worker-two"]);
    expect(whoOf(ARC.worker1.sessionKey)).toEqual(["worker-one"]);
    expect(whoOf(ARC.worker1.sessionKey, { scope: "tree" })).toEqual([
      "build-manager",
      "main",
      "worker-one",
      "worker-two",
    ]);
    expect(whoOf(ARC.worker1.sessionKey, { scope: "all" })).toHaveLength(5);
  });

  it("a read that names another tree's writer finds nothing unless it asks for everything", async () => {
    const deps = arc();
    await write(deps, ARC.stranger.sessionKey, { note: "elsewhere", taskId: "t-1", files: ["x.ts"] });
    for (const raw of [{ who: "stranger" }, { taskId: "t-1" }, { file: "x.ts" }, { scope: "tree", who: "stranger" }]) {
      expect(read(deps, ARC.manager.sessionKey, raw).page.entries).toEqual([]);
    }
    expect(read(deps, ARC.manager.sessionKey, { scope: "all", who: "stranger" }).page.entries).toHaveLength(1);
  });

  it("a reader that is not a session reads everything, and must name a session for a branch or a tree", () => {
    const deps = arc();
    expect(read(deps, null).scope).toBe("all");
    expect(queryJournal({ readerSessionKey: null, raw: { scope: "branch" }, maxBytes: 1_000 }, deps)).toMatchObject({
      ok: false,
      field: "scope",
    });
  });

  it("a read by a session the store does not know is refused, whatever its scope: its project is unknown too", () => {
    for (const raw of [{}, { scope: "tree" }, { scope: "all" }]) {
      expect(
        queryJournal({ readerSessionKey: "agent:main:subagent:ghost", raw, maxBytes: 1_000 }, arc()),
      ).toMatchObject({ ok: false, code: "unknown_session" });
    }
  });
});

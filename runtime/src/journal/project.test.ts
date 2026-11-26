import { describe, expect, it } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { ARC, arcServiceDeps, memoryJournal, PROJECTS } from "./journal.test-helpers.js";
import { writeLifecycleTaskEvent } from "./lifecycle-events.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * Every journal entry carries its writer's project, stamped by the journal
 * from the writer's filing, and a read keeps to the reader's project unless it
 * names another or all (private-repo/1p/tasks/journal-tagged-with-its-project.md).
 * The ARC fixture is an arc across two projects: `away` is a worker under the
 * manager, filed under another project from the rest.
 */

type Who = (typeof ARC)[keyof typeof ARC];

function arc(): JournalServiceDeps {
  return arcServiceDeps(memoryJournal().store);
}

async function write(deps: JournalServiceDeps, who: Who, raw: Record<string, unknown> = {}) {
  const result = await appendJournalEntry(
    {
      sessionKey: who.sessionKey,
      raw: {
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: `from ${who.who}`,
        ...raw,
      },
      idemKey: null,
    },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

function read(deps: JournalServiceDeps, reader: Who | null, raw: Record<string, unknown> = {}) {
  const result = queryJournal({ readerSessionKey: reader?.sessionKey ?? null, raw, maxBytes: 1_000_000 }, deps);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

const writers = (deps: JournalServiceDeps, reader: Who | null, raw: Record<string, unknown> = {}) =>
  read(deps, reader, raw)
    .page.entries.map((entry) => entry.who)
    .toSorted();

async function everyoneWrites(deps: JournalServiceDeps): Promise<void> {
  for (const who of [ARC.main, ARC.manager, ARC.worker1, ARC.away, ARC.stranger]) {
    await write(deps, who);
  }
}

describe("a journal entry's project", () => {
  it("is its writer's filing, stamped by the journal: a project in the fields is not the writer's to say", async () => {
    const deps = arc();
    const written = await write(deps, ARC.worker1, { project: PROJECTS.away.id });
    expect(written.identity.project).toBe(PROJECTS.build.id);
    expect(read(deps, null).page.entries).toMatchObject([{ who: "worker-one", project: PROJECTS.build.id }]);
  });

  it("the journal tool refuses a project on a write, by name", async () => {
    const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, arc);
    await expect(
      tool.execute("call-1", {
        action: "write",
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
        project: PROJECTS.away.id,
      }),
    ).rejects.toThrow(/write does not take project/);
  });
});

describe("a journal read's project", () => {
  it("is the reader's own by default, in its branch and in every tree", async () => {
    const deps = arc();
    await everyoneWrites(deps);
    expect(read(deps, ARC.manager).project).toBe(PROJECTS.build.id);
    // The away worker is in the manager's branch, but in another project.
    expect(writers(deps, ARC.manager)).toEqual(["build-manager", "worker-one"]);
    expect(writers(deps, ARC.manager, { scope: "all" })).toEqual(["build-manager", "main", "stranger", "worker-one"]);
    expect(writers(deps, ARC.away, { scope: "all" })).toEqual(["worker-away"]);
  });

  it("names another project by its id or exact name, or every project with all", async () => {
    const deps = arc();
    await everyoneWrites(deps);
    expect(writers(deps, ARC.manager, { project: PROJECTS.away.id })).toEqual(["worker-away"]);
    expect(writers(deps, ARC.manager, { project: "away" })).toEqual(["worker-away"]);
    const all = read(deps, ARC.manager, { project: "all" });
    expect(all.project).toBeNull();
    expect(all.page.entries.map((entry) => entry.who).toSorted()).toEqual([
      "build-manager",
      "worker-away",
      "worker-one",
    ]);
  });

  // arc-live's picker asks for the runtime's own rows (a started harness's start and finish), and keeps the scope a plain
  // read keeps: the reader's branch and project.
  it("keeps the same scope for a read that asks for the runtime's own rows", async () => {
    const deps = arc();
    for (const who of [ARC.worker1, ARC.away, ARC.stranger]) {
      await writeLifecycleTaskEvent(
        {
          sessionKey: who.sessionKey,
          entry: undefined,
          event: { runId: "r1", data: { phase: "start" } },
          teammate: true,
        },
        deps,
      );
    }
    expect(writers(deps, ARC.manager)).toEqual([]);
    expect(writers(deps, ARC.manager, { runtime: true })).toEqual(["worker-one"]);
    expect(writers(deps, ARC.manager, { runtime: true, scope: "all" })).toEqual(["stranger", "worker-one"]);
    expect(writers(deps, ARC.away, { runtime: true, scope: "all" })).toEqual(["worker-away"]);
  });

  it("a project that names none here is refused by field, without repeating it", () => {
    const result = queryJournal(
      { readerSessionKey: ARC.manager.sessionKey, raw: { project: "no-such-project" }, maxBytes: 1_000 },
      arc(),
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_field", field: "project" });
    expect(JSON.stringify(result)).not.toContain("no-such-project");
  });

  it("a reader that is not a session reads every project unless it names one", async () => {
    const deps = arc();
    await everyoneWrites(deps);
    expect(read(deps, null).project).toBeNull();
    expect(writers(deps, null)).toHaveLength(5);
    expect(writers(deps, null, { project: PROJECTS.away.id })).toEqual(["worker-away"]);
  });

  it("the tool says which project it read, and names each entry's only on a read of every project", async () => {
    const deps = arc();
    await everyoneWrites(deps);
    const run = async (raw: Record<string, unknown>) => {
      const result = await createJournalTool({ sessionKey: ARC.manager.sessionKey }, () => deps).execute("", {
        action: "read",
        ...raw,
      });
      return JSON.parse((result.content[0] as { text: string }).text) as {
        project: string;
        entries: Array<Record<string, unknown>>;
      };
    };
    const own = await run({});
    expect(own.project).toBe(PROJECTS.build.id);
    expect(own.entries.every((entry) => !("project" in entry))).toBe(true);
    const every = await run({ project: "all" });
    expect(every.project).toBe("all");
    expect(every.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ who: "worker-away", project: PROJECTS.away.id })]),
    );
  });
});

describe("a blurb recorded in the journal", () => {
  it("is found by project and division while it waits, and shows as answered afterwards", async () => {
    const deps = arc();
    const blurb = { kind: "event", urgency: "notable", scale: "task", taskId: "R-a1b2" };
    await write(deps, ARC.worker1, { ...blurb, status: "waiting", note: "Which login: email or phone?" });
    await write(deps, ARC.away, { ...blurb, taskId: "R-c3d4", status: "waiting", note: "Elsewhere's question" });
    // The runtime's own hand-off event is waiting too, and routine.
    await write(deps, ARC.worker2, { kind: "event", status: "waiting", note: "Handed off: paused for another task." });

    const waiting = { kind: "event", status: "waiting", minUrgency: "notable", division: "team-build" };
    expect(read(deps, ARC.manager, waiting).page.entries).toMatchObject([{ taskId: "R-a1b2", who: "worker-one" }]);
    expect(read(deps, ARC.away, waiting).page.entries).toMatchObject([{ taskId: "R-c3d4", who: "worker-away" }]);
    expect(read(deps, ARC.away, { ...waiting, project: PROJECTS.build.name }).page.entries).toMatchObject([
      { taskId: "R-a1b2" },
    ]);

    // The answer reaches the requester, which journals it answered under the same id.
    const later = arcServiceDeps(deps.store, () => 2_000);
    await write(later, ARC.worker1, { ...blurb, status: "completed", note: "Answered: email." });
    const answered = (raw: Record<string, unknown>) =>
      read(later, ARC.manager, { taskId: "R-a1b2", scope: "tree", ...raw }).page.entries.map((entry) => [
        entry.status,
        entry.currentStatus,
      ]);
    expect(answered({})).toEqual([["completed", null]]);
    expect(answered({ history: true })).toEqual([
      ["completed", null],
      ["waiting", "completed"],
    ]);
    // Answered, it no longer waits: the later entry of its task superseded the waiting one.
    expect(read(later, ARC.manager, waiting).page.entries).toEqual([]);
  });
});

describe("a hostile project on a read", () => {
  it.each<[string, unknown, string | null]>([
    ["all in capitals reads every project", "ALL", null],
    ["blank keeps to the reader's own", "   ", PROJECTS.build.id],
    ["a name in another case finds its project", "AWAY", PROJECTS.away.id],
  ])("%s", (_name, project, expected) => {
    expect(read(arc(), ARC.manager, { project }).project).toBe(expected);
  });

  it.each<[string, unknown]>([
    ["longer than the limit", "p".repeat(257)],
    ["with a control character", "proj-build\u001b[2J"],
    ["not a string", 7],
    ["a traversal", "../proj-build"],
    ["a wildcard", "%"],
  ])("%s is refused by field", (_name, project) => {
    const result = queryJournal({ readerSessionKey: ARC.manager.sessionKey, raw: { project }, maxBytes: 1_000 }, arc());
    expect(result).toMatchObject({ ok: false, code: "invalid_field", field: "project" });
  });
});

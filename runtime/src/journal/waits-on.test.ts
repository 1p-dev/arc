import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { openJournalDb } from "./database.js";
import { parseJournalWrite } from "./fields.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";
import { createJournalStore } from "./store.js";

/**
 * A named wait (`waitsOn`): what a waiting or blocked status waits on, so the
 * runtime can wake its writer, and can tell a wait that names nothing
 * (arc-arc arc-000000000000/plans/open-work-surfaces/plan.md, S1).
 */

const NOW = Date.parse("2026-12-01T09:00:00Z");
const HOUR = 60 * 60_000;

const WAITING = {
  kind: "status",
  scale: "task",
  urgency: "routine",
  status: "waiting",
  taskId: "T-wait",
  note: "waiting on the gate",
};

let directory: string | null = null;

afterEach(() => {
  if (directory) {
    fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  }
});

function parse(raw: Record<string, unknown>) {
  return parseJournalWrite({ ...WAITING, ...raw }, { nowMs: NOW });
}

function refusal(raw: Record<string, unknown>) {
  const parsed = parse(raw);
  if (parsed.ok) {
    throw new Error("expected a refusal");
  }
  return parsed;
}

async function write(deps: JournalServiceDeps, raw: Record<string, unknown>) {
  const result = await appendJournalEntry(
    { sessionKey: ARC.worker1.sessionKey, raw: { ...WAITING, ...raw }, idemKey: null },
    deps,
  );
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result;
}

function entries(deps: JournalServiceDeps) {
  const result = queryJournal({ readerSessionKey: null, raw: { history: true }, maxBytes: 1_000_000 }, deps);
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.page.entries;
}

describe("waitsOn, as a write sends it", () => {
  it.each([
    ["session", "agent:arc-manager:subagent:a2a-1"],
    ["task", "roll-26b"],
    ["run", "whk_0123456789abcdef01234567"],
    ["question", "q-77"],
    ["lock", "deploy-mai"],
    ["report", "steady-block"],
  ])("takes a %s wait", (kind, ref) => {
    expect(parse({ waitsOn: { kind, ref } })).toMatchObject({ ok: true, value: { waitsOn: { kind, ref } } });
  });

  it("takes one on a blocked status too", () => {
    expect(parse({ status: "blocked", waitsOn: { kind: "lock", ref: "deploy-mai" } })).toMatchObject({ ok: true });
  });

  it("is absent when not sent", () => {
    const parsed = parse({});
    expect(parsed.ok && parsed.value).not.toHaveProperty("waitsOn");
  });

  it.each(["active", "completed", "stopped", "failed"])("is refused on a %s status", (status) => {
    expect(refusal({ status, waitsOn: { kind: "task", ref: "x" } })).toMatchObject({ field: "waitsOn" });
  });

  it("is refused on an event, whatever its status", () => {
    expect(refusal({ kind: "event", note: "handed on", waitsOn: { kind: "task", ref: "x" } })).toMatchObject({
      field: "waitsOn",
    });
  });

  it.each([
    ["a string", "task:roll-26b"],
    ["a list", [{ kind: "task", ref: "x" }]],
    ["an unknown kind", { kind: "person", ref: "Frank" }],
    ["an extra key", { kind: "task", ref: "x", until: "tomorrow" }],
    ["no ref", { kind: "task" }],
    ["a blank ref", { kind: "task", ref: "   " }],
    ["a ref with a control character", { kind: "lock", ref: "deploy\u0000mai" }],
    ["a ref past its length", { kind: "session", ref: "s".repeat(257) }],
    ["a task ref past a task id's length", { kind: "task", ref: "t".repeat(129) }],
    ["an unknown report", { kind: "report", ref: "boot-cpu" }],
    ["a run named by anything but its id", { kind: "run", ref: "ep-123" }],
  ])("is refused as %s", (_label, waitsOn) => {
    expect(refusal({ waitsOn }).field).toMatch(/^waitsOn/);
  });

  describe("a ref that is a secret", () => {
    // A real-shaped run_notice URL: its last segment is the credential that posts a result (review of #722, P1).
    const URL_REF = "https://mai.example.com/webhooks/rn_SynthToken0123456789ab"; // secret-scan-ok: synthetic fixture
    const SEGMENT = "rn_SynthToken0123456789ab"; // secret-scan-ok: synthetic fixture

    it.each([
      ["a run_notice URL as a run", { kind: "run", ref: URL_REF }],
      ["a run_notice URL under another kind", { kind: "session", ref: URL_REF }],
      ["its path segment as a run", { kind: "run", ref: SEGMENT }],
    ])("is refused: %s", (_label, waitsOn) => {
      const refused = refusal({ waitsOn });
      expect(refused.field).toBe("waitsOn.ref");
      expect(refused.message).toMatch(/run_notice/);
      expect(refused.message).not.toContain("SynthToken");
    });

    it("never reaches the store", async () => {
      const { db, store } = memoryJournal();
      const result = await appendJournalEntry(
        {
          sessionKey: ARC.worker1.sessionKey,
          raw: { ...WAITING, waitsOn: { kind: "run", ref: URL_REF } },
          idemKey: null,
        },
        arcServiceDeps(store, () => NOW),
      );
      expect(result).toMatchObject({ ok: false, field: "waitsOn.ref" });
      expect(db.prepare("SELECT COUNT(*) AS n FROM journal_entries").get()).toEqual({ n: 0 });
    });
  });

  it("names a lock as the lock tool stores it, lowercased", () => {
    expect(parse({ waitsOn: { kind: "lock", ref: "Deploy-Mai" } })).toMatchObject({
      ok: true,
      value: { waitsOn: { kind: "lock", ref: "deploy-mai" } },
    });
  });

  it("names what a missing ref should be", () => {
    expect(refusal({ waitsOn: { kind: "run", ref: "" } }).message).toMatch(/run_notice/);
  });

  describe("a time", () => {
    it("is stored as ISO in UTC", () => {
      expect(parse({ waitsOn: { kind: "time", ref: "2026-12-01T12:30:00+01:00" } })).toMatchObject({
        ok: true,
        value: { waitsOn: { kind: "time", ref: "2026-12-01T11:30:00.000Z" } },
      });
    });

    it.each([
      ["not a time", "after lunch"],
      ["a time without its zone", "2026-12-01T18:00:00"],
      ["a date in words", "Dec 1 2026 18:00 GMT"],
      ["in the past", new Date(NOW - HOUR).toISOString()],
      ["now", new Date(NOW).toISOString()],
      ["more than 7 days ahead", new Date(NOW + 7 * 24 * HOUR + 1).toISOString()],
    ])("is refused when %s", (_label, ref) => {
      expect(refusal({ waitsOn: { kind: "time", ref } }).field).toBe("waitsOn.ref");
    });

    it("is taken 7 days ahead exactly", () => {
      expect(parse({ waitsOn: { kind: "time", ref: new Date(NOW + 7 * 24 * HOUR).toISOString() } })).toMatchObject({
        ok: true,
      });
    });
  });
});

describe("a named wait, written and read back", () => {
  it("is stored and read back", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    await write(deps, { waitsOn: { kind: "task", ref: "roll-26b" } });
    expect(entries(deps)[0]).toMatchObject({ status: "waiting", waitsOn: { kind: "task", ref: "roll-26b" } });
  });

  it("checks a time against the service's clock", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    const result = await appendJournalEntry(
      {
        sessionKey: ARC.worker1.sessionKey,
        raw: { ...WAITING, waitsOn: { kind: "time", ref: new Date(NOW - 1).toISOString() } },
        idemKey: null,
      },
      deps,
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_field", field: "waitsOn.ref" });
  });

  it("is absent on an entry that names none", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    await write(deps, {});
    expect(entries(deps)[0]).not.toHaveProperty("waitsOn");
  });

  it("goes into the stored columns the runtime looks waits up by", async () => {
    const { db, store } = memoryJournal();
    await write(
      arcServiceDeps(store, () => NOW),
      { waitsOn: { kind: "report", ref: "steady-block" } },
    );
    expect(
      db
        .prepare(
          "SELECT task_id FROM journal_entries INDEXED BY idx_journal_entries_wait WHERE wait_kind = ? AND wait_ref = ?",
        )
        .all("report", "steady-block"),
    ).toEqual([{ task_id: "T-wait" }]);
  });

  it("makes a write with a different wait a new entry, not a replay of the one before", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    const first = await appendJournalEntry(
      { sessionKey: ARC.worker1.sessionKey, raw: { ...WAITING, waitsOn: { kind: "task", ref: "a" } }, idemKey: "c1" },
      deps,
    );
    const second = await appendJournalEntry(
      { sessionKey: ARC.worker1.sessionKey, raw: { ...WAITING, waitsOn: { kind: "task", ref: "b" } }, idemKey: "c1" },
      deps,
    );
    const replay = await appendJournalEntry(
      { sessionKey: ARC.worker1.sessionKey, raw: { ...WAITING, waitsOn: { kind: "task", ref: "b" } }, idemKey: "c1" },
      deps,
    );
    expect(first.ok && second.ok && replay.ok).toBe(true);
    expect(second).toMatchObject({ duplicate: false });
    expect(replay).toMatchObject({ duplicate: true });
  });
});

describe("a named wait's ref, checked at write", () => {
  function depsWith(check: NonNullable<JournalServiceDeps["checkWait"]>) {
    return { ...arcServiceDeps(memoryJournal().store, () => NOW), checkWait: check };
  }

  it("is refused with the check's words, and nothing is stored", async () => {
    const deps = depsWith(async () => ({ ok: false, message: "waitsOn.ref: no session here has that key." }));
    const result = await appendJournalEntry(
      {
        sessionKey: ARC.worker1.sessionKey,
        raw: { ...WAITING, waitsOn: { kind: "session", ref: "agent:x:main" } },
        idemKey: null,
      },
      deps,
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_field", field: "waitsOn.ref", message: /no session/ });
    expect(entries(deps)).toEqual([]);
  });

  it("is stored with the check's warning passed on", async () => {
    const deps = depsWith(async () => ({ ok: true, warning: "waitsOn names your own session." }));
    const result = await write(deps, { waitsOn: { kind: "session", ref: ARC.worker1.sessionKey } });
    expect(result.warning).toBe("waitsOn names your own session.");
  });

  it("is checked as the writer's, in the writer's project, at the write's time", async () => {
    const check = vi.fn<NonNullable<JournalServiceDeps["checkWait"]>>(async () => ({ ok: true }));
    await write(depsWith(check), { waitsOn: { kind: "lock", ref: "deploy-mai" } });
    expect(check).toHaveBeenCalledWith(
      ARC.worker1.sessionKey,
      { kind: "lock", ref: "deploy-mai" },
      {
        project: ARC.worker1.project,
        nowMs: NOW,
      },
    );
  });

  it("checks a mixed-case lock as the lock tool stored it", async () => {
    const check = vi.fn<NonNullable<JournalServiceDeps["checkWait"]>>(async () => ({ ok: true }));
    const deps = depsWith(check);
    await write(deps, { waitsOn: { kind: "lock", ref: "Deploy-Mai" } });
    expect(check.mock.calls[0]?.[1]).toEqual({ kind: "lock", ref: "deploy-mai" });
    expect(entries(deps)[0]).toMatchObject({ waitsOn: { kind: "lock", ref: "deploy-mai" } });
  });

  it("stores the ref the check gives back: a session's canonical key", async () => {
    const deps = depsWith(async () => ({ ok: true, ref: "agent:ops:main" }));
    await write(deps, { waitsOn: { kind: "session", ref: "AGENT:Ops:main" } });
    expect(entries(deps)[0]).toMatchObject({ waitsOn: { kind: "session", ref: "agent:ops:main" } });
  });

  it("answers an identical retry as a replay, though what it names has moved on since", async () => {
    let verdict: Awaited<ReturnType<NonNullable<JournalServiceDeps["checkWait"]>>> = { ok: true };
    const deps = depsWith(async () => verdict);
    const raw = { ...WAITING, waitsOn: { kind: "run", ref: "whk_0123456789abcdef01234567" } };
    const first = await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw, idemKey: "call-9" }, deps);
    verdict = { ok: false, message: "waitsOn.ref: that run has already reported back." };
    const retry = await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw, idemKey: "call-9" }, deps);
    expect(first).toMatchObject({ ok: true, duplicate: false });
    expect(retry).toMatchObject({ ok: true, duplicate: true });
    const fresh = await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw, idemKey: "call-10" }, deps);
    expect(fresh).toMatchObject({ ok: false, field: "waitsOn.ref" });
  });

  it("is not checked when the entry names no wait", async () => {
    const check = vi.fn<NonNullable<JournalServiceDeps["checkWait"]>>(async () => ({ ok: false, message: "x" }));
    await write(depsWith(check), {});
    expect(check).not.toHaveBeenCalled();
  });
});

describe("the journal tool's waitsOn", () => {
  function tool(deps: JournalServiceDeps) {
    return createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
  }

  it("is written and shown back to the model", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    await tool(deps).execute("call-1", { action: "write", ...WAITING, waitsOn: { kind: "lock", ref: "deploy-mai" } });
    const read = (await tool(deps).execute("call-2", { action: "read", scope: "all" })) as {
      content: Array<{ text: string }>;
    };
    expect(JSON.parse(read.content[0].text).entries[0]).toMatchObject({
      waitsOn: { kind: "lock", ref: "deploy-mai" },
    });
  });

  it("on a read is refused as a write's parameter", async () => {
    const deps = arcServiceDeps(memoryJournal().store, () => NOW);
    await expect(
      tool(deps).execute("call-3", { action: "read", waitsOn: { kind: "lock", ref: "deploy-mai" } }),
    ).rejects.toThrow(/waitsOn/);
  });
});

describe("journal.db version 7", () => {
  const V6_TABLE = `
    CREATE TABLE journal_entries (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, who TEXT NOT NULL, session_key TEXT NOT NULL,
      manager_key TEXT, root_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'waiting', 'blocked', 'stopped', 'completed', 'failed')),
      task_id TEXT, note TEXT NOT NULL, idem_key TEXT, role TEXT, teams TEXT,
      kind TEXT NOT NULL DEFAULT 'status', scale TEXT NOT NULL DEFAULT 'task',
      urgency TEXT NOT NULL DEFAULT 'routine', arc TEXT, project TEXT,
      runtime INTEGER NOT NULL DEFAULT 0 CHECK (runtime IN (0, 1)), headline TEXT
    );`;

  function v6File(): string {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-waits-"));
    const file = path.join(directory, "journal.db");
    const old = new DatabaseSync(file);
    old.exec(`
      ${V6_TABLE}
      INSERT INTO journal_entries (id, at, who, session_key, root_key, status, task_id, note, project)
        VALUES (41, 1, 'worker-one', '${ARC.worker1.sessionKey}', 'agent:main:main', 'waiting', 'T-old', 'old', 'proj-build');
      PRAGMA user_version = 6;
    `);
    old.close();
    return file;
  }

  it("upgrades a version 6 file in place, keeping its rows and ids, the old wait naming nothing", () => {
    const db = openJournalDb(v6File());
    try {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: JOURNAL_DB_SCHEMA_VERSION });
      const columns = (db.prepare("PRAGMA table_info(journal_entries)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      expect(columns).toEqual(expect.arrayContaining(["wait_kind", "wait_ref"]));
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_journal_entries_wait'").get(),
      ).toEqual({ name: "idx_journal_entries_wait" });
      const deps = arcServiceDeps(createJournalStore({ db: () => db, write: async (run) => run() }));
      const [entry] = entries(deps);
      expect(entry).toMatchObject({ id: 41, note: "old", status: "waiting" });
      expect(entry).not.toHaveProperty("waitsOn");
    } finally {
      db.close();
    }
  });

  it("is still written and read by a build before it, which names only its own columns", () => {
    const file = v6File();
    openJournalDb(file).close();
    // What a version 6 build does on a version 7 file after a rollback: it leaves the schema alone
    // (`user_version` is not lower than its own) and names its own columns in every statement.
    const older = new DatabaseSync(file);
    try {
      older
        .prepare(
          `INSERT INTO journal_entries
             (at, who, session_key, manager_key, root_key, status, task_id, note, idem_key, role, teams,
              kind, scale, urgency, arc, project, runtime, headline)
           VALUES (2, 'worker-one', ?, NULL, 'agent:main:main', 'waiting', 'T-new', 'after a rollback', NULL, NULL, NULL,
                   'status', 'task', 'routine', NULL, 'proj-build', 0, NULL)`,
        )
        .run(ARC.worker1.sessionKey);
      expect(
        older.prepare("SELECT note, wait_kind, wait_ref FROM journal_entries WHERE task_id = 'T-new'").get(),
      ).toEqual({ note: "after a rollback", wait_kind: null, wait_ref: null });
    } finally {
      older.close();
    }
  });
});

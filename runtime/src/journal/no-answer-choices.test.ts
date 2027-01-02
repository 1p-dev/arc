import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { assertToolArguments } from "../agents/tools/tool-arguments.js";
import { ErrorCodes } from "../gateway/protocol/index.js";
import { JOURNAL_DB_SCHEMA_VERSION } from "../player-one-db/journal-schema.js";
import { openJournalDb } from "./database.js";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { JOURNAL_RPC_METHODS as M, createJournalHandlers } from "./rpc.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "./service.js";
import { createJournalStore } from "./store.js";

/**
 * A journal entry carries no answer choices: a question for the operator goes through the operator inbox, so
 * `options`, `recommendation`, `default` and `defaultBy` are no parameter of a write, on the `journal` tool or on
 * `journal.append`, and journal.db has no `choices` column. A file an earlier build of this branch made, with that
 * column left in it, still opens, reads and writes at schema 6: the column is left alone, never read and never dropped.
 */

const CHOICE_PARAMETERS = ["options", "recommendation", "default", "defaultBy"] as const;

const WRITE = {
  kind: "status",
  scale: "task",
  urgency: "major",
  status: "waiting",
  note: "Ready to merge",
  taskId: "t-9",
};

type Call = { ok: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } };

function rpc() {
  const { store } = memoryJournal();
  let clock = 1_000;
  const handlers = createJournalHandlers(() => arcServiceDeps(store, () => clock++));
  return async (method: string, params: unknown): Promise<Call> => {
    const respond = vi.fn();
    await handlers[method]?.({
      params,
      respond,
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.admin", "operator.write"],
          client: { id: "player-one-control-ui", mode: "ui" },
        },
      },
    } as never);
    const [ok, result, error] = respond.mock.calls[0] ?? [];
    return { ok: ok === true, result, error };
  };
}

describe("a journal write takes no answer choices", () => {
  it("is refused by journal.append for each of them, and nothing is written", async () => {
    const call = rpc();
    for (const name of CHOICE_PARAMETERS) {
      const refused = await call(M.append, { sessionKey: ARC.worker2.sessionKey, ...WRITE, [name]: "x" });
      expect(refused.ok, name).toBe(false);
      expect(refused.error?.code, name).toBe(ErrorCodes.INVALID_REQUEST);
      // The gateway counts a parameter it does not take and lists the ones it does; none of these is listed.
      expect(refused.error?.message, name).toMatch(/does not take one of the parameters it was sent/u);
      expect(refused.error?.message, name).not.toContain(name);
    }
    const read = await call(M.query, { taskId: "t-9" });
    expect(read.result?.entries).toEqual([]);
  });

  it("is refused by the journal tool's argument check for each of them, by name", () => {
    const journal = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () =>
      arcServiceDeps(memoryJournal().store),
    );
    for (const name of CHOICE_PARAMETERS) {
      expect(() => assertToolArguments(journal, { action: "write", ...WRITE, [name]: "x" }), name).toThrow(
        new RegExp(`\`${name}\` is not a parameter of journal`, "u"),
      );
    }
  });
});

describe("journal.db and answer choices", () => {
  let directory: string | null = null;

  afterEach(() => {
    if (directory) {
      fs.rmSync(directory, { recursive: true, force: true });
      directory = null;
    }
  });

  function fileInScratch(): string {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-no-choices-"));
    return path.join(directory, "journal.db");
  }

  function columnsOf(db: DatabaseSync): string[] {
    return (db.prepare("PRAGMA table_info(journal_entries)").all() as Array<{ name: string }>).map(({ name }) => name);
  }

  function versionOf(db: DatabaseSync): number {
    return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  }

  function depsOver(db: DatabaseSync): JournalServiceDeps {
    return arcServiceDeps(createJournalStore({ db: () => db, write: async (run) => run() }));
  }

  it("is made with no choices column", () => {
    const db = openJournalDb(fileInScratch());
    try {
      expect(versionOf(db)).toBe(JOURNAL_DB_SCHEMA_VERSION);
      expect(columnsOf(db)).not.toContain("choices");
      expect(columnsOf(db)).toContain("headline");
    } finally {
      db.close();
    }
  });

  it("opens, reads and writes at the same version with a choices column left in it, and leaves it be", async () => {
    const file = fileInScratch();
    openJournalDb(file).close();
    const left = new DatabaseSync(file);
    left.exec("ALTER TABLE journal_entries ADD COLUMN choices TEXT");
    left.close();

    const db = openJournalDb(file);
    try {
      expect(versionOf(db)).toBe(JOURNAL_DB_SCHEMA_VERSION);
      expect(columnsOf(db)).toContain("choices");
      const deps = depsOver(db);
      const raw = { ...WRITE, headline: "Waits on review: merge the fix" };
      const written = await appendJournalEntry({ sessionKey: ARC.worker1.sessionKey, raw, idemKey: null }, deps);
      expect(written.ok).toBe(true);
      // A value an old build left in the column is never read back.
      db.exec(`UPDATE journal_entries SET choices = '["merge","hold"]'`);
      const read = queryJournal({ readerSessionKey: null, raw: { history: true }, maxBytes: 1_000_000 }, deps);
      expect(read.ok).toBe(true);
      const [entry] = read.ok ? read.page.entries : [];
      expect(entry).toMatchObject({ note: "Ready to merge", headline: "Waits on review: merge the fix" });
      expect(entry).not.toHaveProperty("choices");
      expect(columnsOf(db)).toContain("choices");
    } finally {
      db.close();
    }
  });
});

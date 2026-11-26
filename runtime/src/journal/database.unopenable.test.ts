import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJournalTool } from "../agents/tools/journal-tool.js";
import { __resetMaintenanceRegistrationsForTest } from "../gateway/maintenance-scheduler.js";
import { setJournalDbPathForTests } from "./database.js";
import { ARC, arcServiceDeps } from "./journal.test-helpers.js";
import { startJournalPrune } from "./prune.js";
import { createJournalStore } from "./store.js";

/** Each entry its own task: a read shows each task's latest entry only. */
const fixtureTask = (() => {
  let n = 0;
  return () => `t-fixture-${++n}`;
})();

/**
 * A journal.db that cannot be opened (corrupt, or not a database at all) costs
 * the journal and nothing else: each call fails cleanly with a code that says
 * so, the handle each attempt opened is closed rather than left to garbage
 * collection, and starting the gateway's prune never opens the file (review of
 * lane C, finding 9).
 */

let directory = "";
let file = "";

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "journal-db-unopenable-"));
  file = path.join(directory, "journal.db");
  fs.writeFileSync(file, "this is not a SQLite database, it is ".repeat(200));
  setJournalDbPathForTests(file);
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetMaintenanceRegistrationsForTest();
  setJournalDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

function text(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0].text;
}

describe("a journal.db that cannot be opened", () => {
  it("fails every journal call cleanly, and closes the handle each attempt opened", async () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    const deps = arcServiceDeps(createJournalStore());
    const tool = createJournalTool({ sessionKey: ARC.worker1.sessionKey }, () => deps);
    for (const params of [
      {
        action: "write",
        kind: "status",
        scale: "task",
        urgency: "routine",
        taskId: fixtureTask(),
        status: "active",
        note: "x",
      },
      { action: "read" },
    ]) {
      const result = await tool.execute("call-1", params);
      expect(JSON.parse(text(result))).toMatchObject({ status: "error", error: "journal_unavailable" });
    }
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("does not stop the gateway: starting the prune neither opens the file nor throws", () => {
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    const stop = startJournalPrune();
    stop();
    expect(close).not.toHaveBeenCalled();
  });
});

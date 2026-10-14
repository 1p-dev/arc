import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { installGatewayTestHooks } from "./test-helpers.js";

/**
 * The suite-scoped fixture wipes the state dir before every test and keeps
 * the same path, so a database handle opened by the previous test would still
 * answer from the file the wipe unlinked. That is how a full-boot suite's
 * second boot found `coordinator-mem` and `general-mem` registered at roots
 * that no longer existed, and the Engram coordinator faulted them into the
 * main session's system-event queue between two drains
 * (`server.reload.test.ts`, runtime-gateway-full-boot, 0.3.223 and 0.3.229).
 *
 * These two cases run in order on purpose: the first writes through both
 * stores and reads its write back (the control that the writer works), the
 * second runs after the fixture's reset and must find neither table. With the
 * reset leaving the handles open, the second case reads the first case's
 * tables through them and fails.
 */
installGatewayTestHooks({ scope: "suite", freshStoresEachTest: true });

const SCRATCH_TABLE = "fix_231_hygiene_state_reset_pin";

function tableExists(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(SCRATCH_TABLE));
}

describe("gateway fixture reset", () => {
  it("writes through the orchestration store and 1p.db within one test", () => {
    for (const db of [getOrchestrationDb(), getPlayerOneDb()]) {
      db.exec(`CREATE TABLE ${SCRATCH_TABLE} (id INTEGER PRIMARY KEY, note TEXT NOT NULL)`);
      db.prepare(`INSERT INTO ${SCRATCH_TABLE} (note) VALUES (?)`).run("written before the reset");
      expect(tableExists(db)).toBe(true);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${SCRATCH_TABLE}`).get()).toEqual({ n: 1 });
    }
  });

  it("hands the next test stores as empty as the state dir it just wiped", () => {
    expect(tableExists(getOrchestrationDb())).toBe(false);
    expect(tableExists(getPlayerOneDb())).toBe(false);
  });
});

// Characterisation pins for the backup audit log (chunk 21, plugin migration).
//
// `backup/audit.ts` is 96 lines of append-only ledger with no test of its own,
// and the audit trail is the only record of who exported or imported what. The
// pins below are written against the plugin implementation where it sits, so
// they must pass unchanged after the module moves into the runtime.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb, getOrchestrationDb as getDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  listAudit,
  writeAudit,
  type AuditAction,
} from "../../runtime/src/backup/audit.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-audit-"));
  setDbPathForTests(nodePath.join(tmpDir, "nested", "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/** Every action the ledger accepts. The UI's audit tab filters on these. */
const ALL_ACTIONS: AuditAction[] = [
  "export.start",
  "export.ready",
  "export.failed",
  "export.download",
  "export.delete",
  "export.expired",
  "import.upload",
  "import.staged",
  "import.preview",
  "import.apply",
  "import.cancel",
  "import.needs_attention",
  "import.failed",
];

describe("backup audit log", () => {
  it("writes an entry whose fields survive the round trip", () => {
    writeAudit("operator-1", "export.start", "exp-1", { scope: "global", parts: 3 });

    const entries = listAudit();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry.actor).toBe("operator-1");
    expect(entry.action).toBe("export.start");
    expect(entry.targetId).toBe("exp-1");
    expect(entry.details).toEqual({ scope: "global", parts: 3 });
    expect(typeof entry.id).toBe("number");
    expect(typeof entry.at).toBe("number");
  });

  it("stores null details when the caller passes none, never the string 'null'", () => {
    writeAudit("operator-1", "export.delete", "exp-1");

    const [entry] = listAudit();
    expect(entry.details).toBeNull();

    // The column, not just the mapped value: a JSON "null" string would read
    // back as null through JSON.parse and hide a write of the wrong shape.
    const row = getDb()
      .prepare(`SELECT detailsJson FROM backup_audit WHERE targetId = 'exp-1'`)
      .get() as { detailsJson: string | null };
    expect(row.detailsJson).toBeNull();
  });

  it("is append-only: a second write of the same target adds a row, never replaces one", () => {
    writeAudit("operator-1", "import.upload", "imp-1");
    writeAudit("operator-2", "import.apply", "imp-1", { applied: 4 });

    const entries = listAudit(100, 0, { targetId: "imp-1" });
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.action).sort()).toEqual(["import.apply", "import.upload"]);
  });

  it("returns newest first", () => {
    // Two writes inside one millisecond would tie on `at` and make the order
    // unobservable, so drive the clock explicitly.
    const realNow = Date.now;
    try {
      let t = 1_000_000;
      Date.now = () => (t += 1000);
      writeAudit("a", "export.start", "exp-old");
      writeAudit("a", "export.ready", "exp-new");
    } finally {
      Date.now = realNow;
    }

    const entries = listAudit();
    expect(entries.map((e) => e.targetId)).toEqual(["exp-new", "exp-old"]);
    expect(entries[0].at).toBeGreaterThan(entries[1].at);
  });

  it("filters by action, by targetId, and by both together", () => {
    writeAudit("a", "export.start", "exp-1");
    writeAudit("a", "export.delete", "exp-1");
    writeAudit("a", "export.start", "exp-2");

    expect(listAudit(100, 0, { action: "export.start" }).map((e) => e.targetId).sort()).toEqual([
      "exp-1",
      "exp-2",
    ]);
    expect(listAudit(100, 0, { targetId: "exp-1" })).toHaveLength(2);
    expect(
      listAudit(100, 0, { action: "export.start", targetId: "exp-1" }).map((e) => e.targetId),
    ).toEqual(["exp-1"]);

    // Control: the filter really narrows. Without it all three rows come back.
    expect(listAudit()).toHaveLength(3);
  });

  it("honours limit and offset over the newest-first order", () => {
    const realNow = Date.now;
    try {
      let t = 2_000_000;
      Date.now = () => (t += 1000);
      for (let i = 0; i < 5; i++) writeAudit("a", "export.start", `exp-${i}`);
    } finally {
      Date.now = realNow;
    }

    expect(listAudit(2, 0).map((e) => e.targetId)).toEqual(["exp-4", "exp-3"]);
    expect(listAudit(2, 2).map((e) => e.targetId)).toEqual(["exp-2", "exp-1"]);
  });

  it("accepts and reads back every audit action the type declares", () => {
    for (const action of ALL_ACTIONS) writeAudit("a", action, `t-${action}`);

    for (const action of ALL_ACTIONS) {
      const entries = listAudit(100, 0, { action });
      expect(entries, `action ${action}`).toHaveLength(1);
      expect(entries[0].action).toBe(action);
    }
  });

  it("defaults to 100 rows", () => {
    for (let i = 0; i < 105; i++) writeAudit("a", "export.start", `exp-${i}`);
    expect(listAudit()).toHaveLength(100);
    expect(listAudit(200)).toHaveLength(105);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { MEMORY_SPACE_WORKSPACE_GAP_RESUME_ID, migration } from "./2026-09-30-memory-space-workspace-gap-resume.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * agency-agent#901: a Memory Space turned off for good only because its folder
 * had no workspace registration gets Sleep back on upgrade, so its next run
 * either registers the folder or faults again with a notice that now reaches
 * the operator. Nothing else that is off may be touched.
 */
let directory: string;
const lines: string[] = [];
const log: PlayerOneMigrationLogger = {
  info: (message) => lines.push(`info:${message}`),
  warn: (message) => lines.push(`warn:${message}`),
};
const context = () => ({ db: getPlayerOneDb(), log });

const FAULT_AT = "2026-09-26T08:00:00.000Z";

function seed(
  slug: string,
  fields: {
    sleepEnabled?: 0 | 1;
    faultCode?: string | null;
    faultPermanence?: string | null;
    faultAt?: string | null;
    lastStartedAt?: string | null;
  } = {},
): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO engram_memory_settings
         (slug, title, sleep_enabled, discovered_at, last_started_at, fault_at, fault_reason,
          fault_scope, fault_permanence, fault_category, fault_code,
          baseline_next_check_at, migrated_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      slug,
      slug,
      fields.sleepEnabled ?? 0,
      "2026-07-01T00:00:00.000Z",
      fields.lastStartedAt === undefined ? "2026-09-25T08:00:00.000Z" : fields.lastStartedAt,
      fields.faultAt === undefined ? FAULT_AT : fields.faultAt,
      `Memory Space ${slug} is not inside a registered workspace.`,
      "memory_space",
      fields.faultPermanence === undefined ? "permanent" : fields.faultPermanence,
      "target_access",
      fields.faultCode === undefined ? "memory_workspace_not_registered" : fields.faultCode,
      Date.parse("2026-10-01T00:00:00.000Z"),
      "2026-07-01T00:00:00.000Z",
      FAULT_AT,
    );
}

function state(slug: string) {
  return getPlayerOneDb()
    .prepare(
      "SELECT sleep_enabled, fault_code, fault_at, fault_reason, baseline_next_check_at FROM engram_memory_settings WHERE slug = ?",
    )
    .get(slug) as {
    sleep_enabled: number;
    fault_code: string | null;
    fault_at: string | null;
    fault_reason: string | null;
    baseline_next_check_at: number | null;
  };
}

beforeEach(() => {
  lines.length = 0;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-gap-resume-"));
  setPlayerOneDbPathForTests(path.join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("the Memory Space workspace-gap resume migration", () => {
  it("has an id matching its file name", () => {
    expect(migration.id).toBe(MEMORY_SPACE_WORKSPACE_GAP_RESUME_ID);
    expect(migration.kind).toBe("boot-once");
  });

  it("turns Sleep back on for a Space the gap alone turned off, and schedules a fresh baseline check", () => {
    seed("stranded-space");

    expect(migration.verify(context())).toBe(false);
    migration.run(context());

    expect(state("stranded-space")).toMatchObject({
      sleep_enabled: 1,
      baseline_next_check_at: null,
      // The fault stays as the Space's history; it is not a switch.
      fault_code: "memory_workspace_not_registered",
      fault_at: FAULT_AT,
    });
    expect(migration.verify(context())).toBe(true);
    expect(lines.some((line) => line.startsWith("info:") && line.includes("stranded-space"))).toBe(true);
  });

  it("leaves every other Space that is off exactly as it is", () => {
    seed("other-fault", { faultCode: "memory_contract_missing" });
    seed("transient-gap", { faultPermanence: "transient" });
    seed("operator-choice", { lastStartedAt: "2026-09-28T08:00:00.000Z" });
    seed("already-on", { sleepEnabled: 1 });
    seed("no-fault-time", { faultAt: null });

    expect(migration.verify(context())).toBe(true);
    migration.run(context());

    expect(state("other-fault").sleep_enabled).toBe(0);
    expect(state("transient-gap").sleep_enabled).toBe(0);
    // A run after the fault means a person turned it back on and off again.
    expect(state("operator-choice").sleep_enabled).toBe(0);
    expect(state("already-on").baseline_next_check_at).not.toBeNull();
    expect(state("no-fault-time").sleep_enabled).toBe(0);
    expect(lines).toEqual([]);
  });

  it("changes nothing the second time", () => {
    seed("stranded-space", { lastStartedAt: null });
    migration.run(context());
    const after = state("stranded-space");

    migration.run(context());

    expect(state("stranded-space")).toEqual(after);
  });
});

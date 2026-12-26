// What an import a restart cut short leaves behind, and the message that says where to look: the folder a merge moved
// aside is named as the message names it.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { mergeDirWithUndo } from "./apply-fs.js";
import type { ApplyContext } from "./apply-types.js";
import { createImportRecord } from "./import-staging.js";
import { getImport, updateImportStatus } from "./registry.js";
import { INTERRUPTED_IMPORT_MESSAGE, settleInterruptedImports } from "./restore-reconcile.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-interrupted-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(tmp, "state"));
  vi.stubEnv("PLAYER_ONE_HOME", join(tmp, "home"));
  mkdirSync(join(tmp, "state"), { recursive: true });
  setOrchestrationDbPathForTests(join(tmp, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "data", "1p.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe("an import a restart cut short", () => {
  it("is recorded with what is still on disk and where the earlier folder is", () => {
    const rec = createImportRecord("operator");
    updateImportStatus(rec.id, "applying");

    expect(settleInterruptedImports()).toBe(1);

    expect(getImport(rec.id)).toMatchObject({ status: "needs_attention", error: INTERRUPTED_IMPORT_MESSAGE });
  });

  it("names the folder a merge moved aside as it is on disk", () => {
    const dest = join(tmp, "notes");
    const staged = join(tmp, "staged");
    mkdirSync(dest);
    mkdirSync(staged);
    writeFileSync(join(dest, "kept.md"), "before\n");
    writeFileSync(join(staged, "added.md"), "imported\n");

    // The merge without its clean-up or its undo, which is where a restart leaves it.
    mergeDirWithUndo({ fsUndo: [], fsCleanup: [] } as unknown as ApplyContext, dest, staged);

    const aside = readdirSync(tmp).find((name) => name.startsWith("notes.preimport-"));
    expect(INTERRUPTED_IMPORT_MESSAGE).toContain('".preimport-"');
    expect(readFileSync(join(tmp, aside ?? "missing", "kept.md"), "utf-8")).toBe("before\n");
    expect(existsSync(join(tmp, aside ?? "missing", "added.md"))).toBe(false);
  });
});

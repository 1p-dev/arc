import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import {
  DEFAULT_SIDEBAR_LAYOUT,
  SIDEBAR_LAYOUT_PREFS_KEY,
  SIDEBAR_LAYOUTS,
  readSidebarLayout,
  readSidebarLayoutValue,
} from "./sidebar-layout.js";

let db: DatabaseSync;
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-sidebar-layout-"));
  db = new (requireNodeSqlite().DatabaseSync)(join(directory, "1p.db"));
  migratePlayerOneDb(db);
});

afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("sidebar layout preference", () => {
  it("defaults to ribbon until the operator chooses Compact Sidebar", () => {
    expect(DEFAULT_SIDEBAR_LAYOUT).toBe("ribbon");
    expect(readSidebarLayout(db)).toBe("ribbon");
  });

  it("reads compact when stored in ui.prefs and returns to ribbon when reset", () => {
    patchUiPrefs({ [SIDEBAR_LAYOUT_PREFS_KEY]: "compact" }, db);
    expect(readSidebarLayout(db)).toBe("compact");
    patchUiPrefs({ [SIDEBAR_LAYOUT_PREFS_KEY]: "ribbon" }, db);
    expect(readSidebarLayout(db)).toBe("ribbon");
  });

  it("reads unknown or malformed values as ribbon", () => {
    expect(readSidebarLayoutValue("compact")).toBe("compact");
    for (const junk of [undefined, null, "", "classic", 1, { layout: "compact" }]) {
      expect(readSidebarLayoutValue(junk)).toBe("ribbon");
    }
    patchUiPrefs({ [SIDEBAR_LAYOUT_PREFS_KEY]: "classic" }, db);
    expect(readSidebarLayout(db)).toBe("ribbon");
  });
});

describe("web UI copy of the sidebar layout preference", () => {
  const ui = readFileSync(fileURLToPath(new URL("../../../ui/src/lib/sidebar-layout.ts", import.meta.url)), "utf8");

  it("uses the same ui.prefs key", () => {
    expect(ui).toContain(`SIDEBAR_LAYOUT_PREFS_KEY = "${SIDEBAR_LAYOUT_PREFS_KEY}"`);
  });

  it("uses the same layout values and default", () => {
    expect(ui).toContain(`SIDEBAR_LAYOUTS = [${SIDEBAR_LAYOUTS.map((layout) => `"${layout}"`).join(", ")}] as const`);
    expect(ui).toContain(`DEFAULT_SIDEBAR_LAYOUT: SidebarLayout = "${DEFAULT_SIDEBAR_LAYOUT}"`);
  });
});

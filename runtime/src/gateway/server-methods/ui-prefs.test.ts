import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { onUiPrefsUpdated } from "../../ui-prefs/events.js";
import { updateUiPref } from "../../ui-prefs/store.js";
import { uiPrefsHandlers } from "./ui-prefs.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-ui-prefs-rpc-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

async function call(method: "ui.prefs.get" | "ui.prefs.set", params: Record<string, unknown> = {}) {
  let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await uiPrefsHandlers[method]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

describe("UI preferences gateway handlers", () => {
  it("persists patches in 1p.db", async () => {
    expect(await call("ui.prefs.get")).toMatchObject({ ok: true, payload: { prefs: {} } });
    expect(
      await call("ui.prefs.set", {
        prefs: { chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} } },
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        prefs: { chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} } },
      },
    });

    closePlayerOneDb();

    expect(await call("ui.prefs.get")).toMatchObject({
      ok: true,
      payload: {
        prefs: { chatFolders: { folders: [{ id: "work", name: "Work" }], assign: {} } },
      },
    });
  });

  it("rejects a non-object patch", async () => {
    expect(await call("ui.prefs.set", { prefs: [] })).toMatchObject({
      ok: false,
      error: { message: "ui.prefs.set requires a prefs object" },
    });
  });

  it("refuses the apps placements key, which only the apps methods write, and keeps the rest of the patch unwritten", async () => {
    const placed = { v: 1, page: [{ source: "arc", name: "pulse" }], panel: [], tile: [] };
    for (const key of ["apps.placements", " apps.placements "]) {
      const result = await call("ui.prefs.set", { prefs: { density: "compact", [key]: placed } });
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("apps.placements");
    }
    expect(await call("ui.prefs.get")).toMatchObject({ ok: true, payload: { prefs: {} } });
    // Control: an ordinary key still writes, so the refusal above is the reserved key's and not a broken handler.
    expect(await call("ui.prefs.set", { prefs: { density: "compact" } })).toMatchObject({ ok: true });
  });

  it("refuses the apps.pages key, which only the apps methods write, and keeps the rest of the patch unwritten", async () => {
    const pages = { v: 1, pages: [{ id: "ops", title: "Ops", onMenu: true, items: [] }] };
    for (const key of ["apps.pages", " apps.pages "]) {
      const result = await call("ui.prefs.set", { prefs: { density: "compact", [key]: pages } });
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("apps.pages");
    }
    expect(await call("ui.prefs.get")).toMatchObject({ ok: true, payload: { prefs: {} } });
  });

  it("refuses the apps.rail key, which only the rail's own methods write, and leaves what is stored as it was", async () => {
    updateUiPref("apps.rail", () => ({ v: 1, entries: [{ kind: "builtin", ref: "inbox", addedBy: "person" }] }));
    const before = await call("ui.prefs.get");
    for (const key of ["apps.rail", " apps.rail "]) {
      for (const value of [{ v: 1, entries: [] }, null]) {
        const result = await call("ui.prefs.set", { prefs: { density: "compact", [key]: value } });
        expect(result.ok).toBe(false);
        expect(result.error?.message).toContain("apps.rail");
      }
    }
    expect(await call("ui.prefs.get")).toEqual(before);
  });

  it("carries the UI source through the preference update event", async () => {
    const events: unknown[] = [];
    const unsubscribe = onUiPrefsUpdated((event) => events.push(event));
    try {
      await call("ui.prefs.set", {
        prefs: { density: "compact" },
        sourceId: "browser-tab-a",
      });
    } finally {
      unsubscribe();
    }

    expect(events).toEqual([
      {
        prefs: { density: "compact" },
        sourceId: "browser-tab-a",
      },
    ]);
  });
});

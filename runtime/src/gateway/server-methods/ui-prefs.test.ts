import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { onUiPrefsUpdated } from "../../ui-prefs/events.js";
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

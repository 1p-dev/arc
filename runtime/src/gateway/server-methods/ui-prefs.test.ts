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

type CallError = { code?: string; message?: string; details?: { code?: string } };
type CallResult = { ok: boolean; payload?: unknown; error?: CallError };

async function call(method: "ui.prefs.get" | "ui.prefs.set", params: Record<string, unknown> = {}, client?: unknown) {
  let result: CallResult | undefined;
  await uiPrefsHandlers[method]({
    params,
    ...(client !== undefined ? { client } : {}),
    respond: (ok: boolean, payload?: unknown, error?: CallError) => {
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

  it("refuses both apps.rail and apps.rail.zones, which only the rail's own methods write, and leaves what is stored as it was", async () => {
    updateUiPref("apps.rail", () => ({ v: 1, entries: [{ kind: "builtin", ref: "inbox", addedBy: "person" }] }));
    updateUiPref("apps.rail.zones", () => ({
      v: 3,
      entries: [{ kind: "builtin", ref: "inbox", zone: "top", addedBy: "person" }],
    }));
    const before = await call("ui.prefs.get");
    for (const base of ["apps.rail", "apps.rail.zones"]) {
      for (const key of [base, ` ${base} `]) {
        for (const value of [{ v: 3, entries: [] }, null]) {
          const result = await call("ui.prefs.set", { prefs: { density: "compact", [key]: value } });
          expect(result.ok, key).toBe(false);
          expect(result.error?.message).toContain(base);
        }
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

  it("refuses non-owner callers on ui.prefs.set and permits owner connections and owner-minted apps", async () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const refused = await call("ui.prefs.set", { prefs: { density: "compact" } }, caller);
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatchObject({ code: "INVALID_REQUEST", details: { code: "owner_only" } });
    }
    expect(await call("ui.prefs.get")).toMatchObject({ ok: true, payload: { prefs: {} } });

    const allowed = await call("ui.prefs.set", { prefs: { density: "compact" } }, ownerApp);
    expect(allowed.ok).toBe(true);
    expect(await call("ui.prefs.get")).toMatchObject({ ok: true, payload: { prefs: { density: "compact" } } });
  });
});

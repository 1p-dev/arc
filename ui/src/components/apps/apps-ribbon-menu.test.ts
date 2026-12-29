import { describe, expect, it, vi } from "vitest";
import type { SavedRailEntry } from "@/components/app-rail/app-rail-order";
import type { AppPage } from "@/components/pages/page-types";
import { listRibbonMenuKeys, ribbonMenuKeys, ribbonPageIds } from "./apps-ribbon-menu";

const P1 = "aaaaaaaa-0000-4000-8000-00000000000a";

const livePage: AppPage = {
  id: "arc-live",
  title: "Live arc",
  onMenu: true,
  items: [{ id: "arc-live", title: "Live arc", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" } } }],
};

const standupPage: AppPage = {
  id: "standup",
  title: "Standup",
  onMenu: true,
  items: [{ id: "standup", title: "Standup", scope: "project", what: { kind: "app", ref: { source: "project", projectId: P1, name: "standup" } } }],
};

describe("ribbonPageIds", () => {
  it("returns only unhidden page entry refs from the saved ribbon", () => {
    expect([
      ...ribbonPageIds([
        { kind: "builtin", ref: "chats" },
        { kind: "project", ref: P1 },
        { kind: "page", ref: "arc-live", hidden: true },
        { kind: "page", ref: "standup" },
      ]),
    ]).toEqual(["standup"]);
    expect([...ribbonPageIds([])]).toEqual([]);
  });
});

describe("ribbonMenuKeys", () => {
  it("returns empty on a never-arranged ribbon even when default placements include Live arc", () => {
    expect(ribbonMenuKeys(["arc/arc-live"], [livePage], [])).toEqual([]);
  });

  it("includes only single-app whole-app pages that are unhidden on the saved ribbon", () => {
    const pages: AppPage[] = [
      // Built-in Dashboard edited down to one whole-app item still never counts as a mirrored app row.
      { ...livePage, id: "dashboard", title: "Dashboard" },
      livePage,
      standupPage,
      // View-pinned and multi-item pages do not mirror into apps.placements.
      {
        id: "live-tasks",
        title: "Tasks",
        onMenu: true,
        items: [{ id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" } }],
      },
      {
        id: "combo",
        title: "Combo",
        onMenu: true,
        items: [livePage.items[0], standupPage.items[0]],
      },
    ];
    const saved: SavedRailEntry[] = [
      { kind: "builtin", ref: "chats" },
      { kind: "page", ref: "dashboard" },
      { kind: "page", ref: "arc-live", hidden: true },
      { kind: "page", ref: "live-tasks" },
      { kind: "page", ref: "combo" },
      { kind: "page", ref: "standup" },
    ];
    expect(ribbonMenuKeys(["arc/arc-live", `project/${P1}/standup`], pages, saved)).toEqual([`project/${P1}/standup`]);
  });

  it("keeps apps whose page id differs from the app name when present on the ribbon, and excludes missing placements", () => {
    const renamed: AppPage = { ...livePage, id: "my-live" };
    const saved: SavedRailEntry[] = [
      { kind: "page", ref: "my-live" },
      { kind: "page", ref: "standup" },
    ];
    // standup is absent from placedKeys (e.g. missing folder), so only arc/arc-live stays on.
    expect(ribbonMenuKeys(["arc/arc-live"], [renamed, standupPage], saved)).toEqual(["arc/arc-live"]);
  });
});

describe("listRibbonMenuKeys", () => {
  it("reads placements, pages and saved rail together, or reuses supplied placedKeys", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "apps.placements") {
        return { type: "res" as const, id: "1", ok: true, payload: { placements: { page: [{ key: "arc/arc-live", missing: false }, { key: `project/${P1}/standup`, missing: false }] } } };
      }
      if (method === "apps.pages.list") {
        return { type: "res" as const, id: "2", ok: true, payload: { pages: [livePage, standupPage] } };
      }
      if (method === "apps.rail.get") {
        return { type: "res" as const, id: "3", ok: true, payload: { entries: [{ kind: "page", ref: "standup" }] } };
      }
      return { type: "res" as const, id: "x", ok: false, error: { code: "INVALID_REQUEST", message: method } };
    });

    expect(await listRibbonMenuKeys({ request })).toEqual([`project/${P1}/standup`]);
    expect(request.mock.calls.map(([m]) => m)).toEqual(["apps.placements", "apps.pages.list", "apps.rail.get"]);

    request.mockClear();
    expect(await listRibbonMenuKeys({ request }, ["arc/arc-live", `project/${P1}/standup`])).toEqual([`project/${P1}/standup`]);
    expect(request.mock.calls.map(([m]) => m)).toEqual(["apps.pages.list", "apps.rail.get"]);
  });
});

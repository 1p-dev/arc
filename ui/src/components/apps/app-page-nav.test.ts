import { describe, expect, it } from "vitest";
import { readPlacedAppPages } from "./apps-registry-api";
import { appPageNavNodes } from "./useAppPageNavNodes";

/** The menu gets a row for each app the operator placed as a Page that this page can open, and for nothing else. */

const placed = (rows: unknown[]) => ({ placements: { page: rows, panel: [], tile: [], window: [] } });

describe("the menu rows for apps placed as pages", () => {
  it("gives each of Arc's own placed pages a row with its title, Live arc included, in the placed order", () => {
    const pages = readPlacedAppPages(
      placed([
        { ref: { source: "arc", name: "arc-live" }, key: "arc/arc-live", title: "Live arc", missing: false },
        { ref: { source: "arc", name: "standup" }, key: "arc/standup", title: "", missing: false },
      ]),
    );
    expect(appPageNavNodes(pages)).toEqual([
      expect.objectContaining({ key: "app-arc-arc-live", to: "/apps/arc/arc-live", label: "Live arc" }),
      expect.objectContaining({ key: "app-arc-standup", to: "/apps/arc/standup", label: "standup" }),
    ]);
  });

  it("leaves out an app that has gone, one that does not read, a project's app whose project id is not one, and a name that is not an app's", () => {
    const pages = readPlacedAppPages(
      placed([
        { ref: { source: "arc", name: "gone" }, key: "arc/gone", title: "gone", missing: true },
        { ref: { source: "arc", name: "broken" }, key: "arc/broken", title: "broken", missing: false, problems: ["/places: …"] },
        { ref: { source: "project", projectId: "p1", name: "mine" }, key: "project/p1/mine", title: "Mine", missing: false },
        { ref: { source: "project", name: "mine" }, key: "project/x/mine", title: "Mine", missing: false },
        { ref: { source: "arc", name: "../admin" }, key: "x", title: "x", missing: false },
        { ref: { source: "arc", name: "Upper" }, key: "x", title: "x", missing: false },
        null,
        "arc-live",
      ]),
    );
    expect(pages).toEqual([]);
    expect(appPageNavNodes(pages)).toEqual([]);
  });

  it("gives a project's placed page a row at its own project's page (A-1126-04)", () => {
    const P = "aaaaaaaa-0000-4000-8000-00000000000a";
    const pages = readPlacedAppPages(
      placed([{ ref: { source: "project", projectId: P, name: "standup" }, key: `project/${P}/standup`, title: "Standup", missing: false }]),
    );
    expect(appPageNavNodes(pages)).toEqual([
      expect.objectContaining({ key: `app-project-${P}-standup`, to: `/apps/project/${P}/standup`, label: "Standup" }),
    ]);
  });

  it("reads an answer with no page placements as none", () => {
    for (const payload of [null, {}, { placements: {} }, { placements: { page: "arc-live" } }]) {
      expect(readPlacedAppPages(payload)).toEqual([]);
    }
  });
});

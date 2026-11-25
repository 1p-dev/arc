import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { APP_PANEL_VIEW_PREFS_KEY, appPanelQuery, readArcAppPanelView } from "@/lib/app-panel-view";

/** The whole app or one tab alone in the side panel, the person's choice (Frank, 25 Nov 2026, 13:08). */
describe("an app's side panel choice, as the page reads it", () => {
  it("is the whole app until the person chooses, and one tab alone when they chose that", () => {
    expect(readArcAppPanelView({}, "arc-live")).toEqual({ panel: "whole" });
    const prefs = { [APP_PANEL_VIEW_PREFS_KEY]: { "arc/arc-live": { panel: "tab", tab: "decisions" }, "arc/pulse": { panel: "whole" } } };
    expect(readArcAppPanelView(prefs, "arc-live")).toEqual({ panel: "tab", tab: "decisions" });
    expect(readArcAppPanelView(prefs, "pulse")).toEqual({ panel: "whole" });
  });

  it("reads anything else as the whole app", () => {
    for (const stored of [{ "arc/arc-live": { panel: "tab", tab: "../x" } }, { "arc/arc-live": "tab" }, [], null]) {
      expect(readArcAppPanelView({ [APP_PANEL_VIEW_PREFS_KEY]: stored }, "arc-live"), JSON.stringify(stored)).toEqual({ panel: "whole" });
    }
  });

  it("opens one tab alone at its view, and the whole app at none", () => {
    expect(appPanelQuery({ panel: "tab", tab: "organization" })).toBe("tab=organization&single=1");
    expect(appPanelQuery({ panel: "whole" })).toBeUndefined();
  });

  it("uses the runtime's key", () => {
    const runtime = readFileSync(path.resolve(__dirname, "../../../runtime/src/apps/panel-view.ts"), "utf8");
    expect(runtime).toContain(`export const APP_PANEL_VIEW_PREFS_KEY = "${APP_PANEL_VIEW_PREFS_KEY}";`);
  });
});

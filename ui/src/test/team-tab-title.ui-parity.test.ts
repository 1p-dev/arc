import { describe, expect, it } from "vitest";

import { teamTabTitle } from "@/components/team-view/team-tab-title";

/**
 * A team tab's title is cut as the runtime cuts it (`fitPanelTitle`, `runtime/src/panels/state.ts`), so a tab the
 * person opens and one the agent opens for the same team carry the same name. The UI cannot import runtime code, so
 * this holds the copy to the module that owns it; the runtime's is read through import.meta.glob, as
 * `team-limits.ui-parity.test.ts` reads its own, so the UI type-check never follows it.
 */
const RUNTIME = import.meta.glob<{ fitPanelTitle: (raw: string, fallback: string) => string }>("../../../runtime/src/panels/state.ts", { eager: true });
const TYPES = import.meta.glob<{ PANEL_TITLE_MAX: number }>("../../../runtime/src/panels/types.ts", { eager: true });

describe("a team tab's title", () => {
  it("is cut at the runtime's limit, 24 characters", () => {
    const types = Object.values(TYPES);
    expect(types, "runtime/src/panels/types.ts has moved: re-point this glob").toHaveLength(1);
    expect(types[0].PANEL_TITLE_MAX).toBe(24);
  });

  it("is what the runtime's fitPanelTitle makes of a name, for names short, long, spaced and empty", () => {
    const modules = Object.values(RUNTIME);
    expect(modules, "runtime/src/panels/state.ts has moved: re-point this glob").toHaveLength(1);
    for (const name of ["Research", "  Two   words \n here ", "a".repeat(24), "a".repeat(25), "The extremely long research team", "   ", "Équipe de recherche très longue ici"]) {
      expect(teamTabTitle(name), JSON.stringify(name)).toBe(modules[0].fitPanelTitle(name, "Team"));
    }
  });
});

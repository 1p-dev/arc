/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const choice = vi.hoisted(() => ({ view: { panel: "tab", tab: "decisions" } as { panel: "whole" } | { panel: "tab"; tab: string } }));
vi.mock("@/lib/app-panel-view", async (load) => ({
  ...(await load<typeof import("@/lib/app-panel-view")>()),
  loadArcAppPanelView: async () => choice.view,
  saveArcAppPanelView: vi.fn(async () => true),
}));

import { AppPanelViewChoice } from "@/components/apps/AppPanelViewChoice";

afterEach(cleanup);

/** The Apps page's own control for the side panel choice (Frank, 25 Nov 2026, 13:08), which the agent also sets. */
describe("the side panel choice on the Apps page", () => {
  it("shows what the person chose, once read: one tab alone, or the whole app", async () => {
    render(<AppPanelViewChoice appName="arc-live" />);
    const trigger = screen.getByRole("combobox", { name: "In the side panel" });
    await waitFor(() => expect(trigger.textContent).toBe("Decisions alone"));
    cleanup();
    choice.view = { panel: "whole" };
    render(<AppPanelViewChoice appName="arc-live" />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "In the side panel" }).textContent).toBe("Whole app"));
  });
});

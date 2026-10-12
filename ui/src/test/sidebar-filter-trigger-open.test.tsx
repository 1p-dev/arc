/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SidebarFilterMenu } from "@/components/sidebar/recent-chats/SidebarFilterMenu";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";

/**
 * The filter button stays selected while its menu is open (operator, 2026-10-12). Its open look keys on
 * aria-expanded: the Tooltip around the trigger hands down its own data-state and overrides the Popover's "open".
 */
describe("the sidebar filter trigger", () => {
  it("is aria-expanded and wears the selected tone while its menu is open", () => {
    const props = { filter: DEFAULT_SIDEBAR_FILTER, onChange: vi.fn(), placement: "scope-row" } as unknown as Parameters<typeof SidebarFilterMenu>[0];
    render(<SidebarFilterMenu {...props} />);
    const trigger = screen.getByLabelText(/^Filter chats/);
    expect(trigger.className).toContain("aria-expanded:bg-sidebar-accent");
    expect(trigger.className).not.toContain("data-[state=open]:bg-sidebar-accent");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });
});

/** @vitest-environment jsdom */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const phone = vi.hoisted(() => ({ on: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }));

import { SidebarFilterMenu } from "@/components/sidebar/recent-chats/SidebarFilterMenu";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";

afterEach(() => {
  cleanup();
  phone.on = false;
});

/**
 * The filter button stays selected while its menu is open (operator, 2026-10-12). Its open look keys on
 * aria-expanded: the Tooltip around the trigger hands down its own data-state and overrides the Popover's "open".
 */
describe("the sidebar filter trigger", () => {
  it("is aria-expanded and wears the selected tone while its menu is open", () => {
    const props = { filter: DEFAULT_SIDEBAR_FILTER, onChange: vi.fn(), placement: "search-box" } as unknown as Parameters<typeof SidebarFilterMenu>[0];
    render(<SidebarFilterMenu {...props} />);
    const trigger = screen.getByLabelText(/^Filter chats/);
    expect(trigger.className).toContain("aria-expanded:bg-sidebar-primary");
    expect(trigger.className).not.toContain("data-[state=open]:bg-");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("draws its active-filter dot as a true circle", () => {
    const props = { filter: { chats: "helpers", status: "any" }, onChange: vi.fn(), placement: "search-box" } as unknown as Parameters<typeof SidebarFilterMenu>[0];
    render(<SidebarFilterMenu {...props} />);
    const dot = screen.getByTestId("sidebar-filter-badge");
    expect(dot).toHaveClass("rounded-full", "[corner-shape:round]");
  });

  it("shows no tooltip on a phone, so it never covers the chips beneath it", () => {
    phone.on = true;
    const props = { filter: { chats: "helpers", status: "unread" }, onChange: vi.fn(), placement: "search-box" } as unknown as Parameters<typeof SidebarFilterMenu>[0];
    render(<SidebarFilterMenu {...props} />);
    const trigger = screen.getByLabelText("Filter chats (Helpers · Unread)");
    trigger.focus();
    expect(trigger).not.toHaveAttribute("data-state", "instant-open");
    expect(trigger).not.toHaveAttribute("data-state", "delayed-open");
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps focus on the opened agent list when chosen from the phone sheet", async () => {
    phone.on = true;
    function MenuAndList() {
      const [picking, setPicking] = useState(false);
      return (
        <>
          <SidebarFilterMenu
            filter={DEFAULT_SIDEBAR_FILTER}
            onChange={vi.fn()}
            onMarkAllRead={vi.fn()}
            agent={{ label: "All agents", onOpenList: () => setPicking(true) }}
          />
          {picking ? <button type="button" ref={(el) => el?.focus()}>All agents choice</button> : null}
        </>
      );
    }
    render(<MenuAndList />);
    const trigger = screen.getByLabelText(/^Filter chats/);
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "All agents" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "All agents choice" })).toHaveFocus();
  });
});

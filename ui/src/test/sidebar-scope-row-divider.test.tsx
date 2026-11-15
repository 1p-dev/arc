/** @vitest-environment jsdom */

/**
 * A hairline ends the sidebar's menu above the agent scope row.
 *
 * Operator, 2026-10-27: "put a dividing line between the bottom of the menu
 * (dashboard / manage) and the agents selector". The line sits only where the
 * menu is above the row; the Sidekick panel's list has no menu there.
 */

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SidebarScopeRow } from "@/components/sidebar/recent-chats/SidebarScopeRow";

describe("the agent scope row", () => {
  it("is preceded by a hairline in the sidebar's border tone when the menu is above it", () => {
    const { container } = render(<SidebarScopeRow afterMenu><button type="button">All agents</button></SidebarScopeRow>);
    const divider = container.querySelector<HTMLElement>("[data-sidebar-nav-divider]");
    expect(divider).not.toBeNull();
    expect(divider!.getAttribute("aria-hidden")).toBe("true");
    expect(divider!.className).toContain("h-px");
    expect(divider!.className).toContain("bg-sidebar-border");
    // 14px above and below it (operator, 2026-10-27: "a little more space";
    // Frank, 2026-11-15: "a bit more spacing between manage and agents").
    expect(divider!.className).toContain("my-3.5");
    expect(divider!.nextElementSibling?.hasAttribute("data-sidebar-scope-row")).toBe(true);
  });

  it("has no hairline when nothing is above it", () => {
    const { container } = render(<SidebarScopeRow afterMenu={false}><button type="button">All agents</button></SidebarScopeRow>);
    expect(container.querySelector("[data-sidebar-nav-divider]")).toBeNull();
    expect(container.querySelector("[data-sidebar-scope-row]")).not.toBeNull();
  });
});

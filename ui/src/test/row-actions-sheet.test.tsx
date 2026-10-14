import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";

/**
 * A row action with a submenu opens it as a bottom sheet on a phone and in
 * the Sidekick side panel, and as a side-opening submenu on the desktop
 * (RowActionSheet in RowActionsMenu.tsx). A Radix submenu assumes room beside
 * its parent; a 460 px column has none, and drawing it over the parent
 * fought Radix's pointer logic (operator, 2026-09-13).
 */
const surface = { mobile: false, sidekickPanel: false };
vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({ ...surface, desktop: !surface.mobile && !surface.sidekickPanel, surface: "desktop" }),
}));

const items: RowAction[] = [
  { key: "rename", label: "Rename", onSelect: () => {} },
  {
    key: "folder",
    label: "Move to folder…",
    submenu: (close) => (
      <div data-testid="folder-picker">
        <button type="button" onClick={close}>Inbox</button>
      </div>
    ),
  },
];

afterEach(() => {
  cleanup();
  surface.mobile = false;
  surface.sidekickPanel = false;
});

describe("a row action with a submenu", () => {
  it("is a side-opening submenu on the desktop", () => {
    render(<RowActionsDropdown items={items} open onOpenChange={() => {}} />);
    const trigger = screen.getByRole("menuitem", { name: /Move to folder/ });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens as a bottom sheet in the side panel, titled by the action, and closes with the pick", () => {
    surface.sidekickPanel = true;
    render(<RowActionsDropdown items={items} open onOpenChange={() => {}} />);
    const row = screen.getByRole("menuitem", { name: /Move to folder/ });
    expect(row.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(row);
    const sheet = screen.getByRole("dialog");
    expect(sheet.textContent).toContain("Move to folder");
    expect(screen.getByTestId("folder-picker")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Inbox" }));
    expect(screen.queryByTestId("folder-picker")).toBeNull();
  });

  it("does the same on a phone", () => {
    surface.mobile = true;
    render(<RowActionsDropdown items={items} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to folder/ }));
    expect(screen.getByTestId("folder-picker")).toBeTruthy();
  });
});

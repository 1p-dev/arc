/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Trash2 } from "lucide-react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { installRowStubs } from "./helpers/sidebar-chat-rows";

/**
 * Text under an opacity loses its sharpness on Windows (ClearType), so a row that can't be chosen is greyed by the colour
 * of its text.
 */
const GREYED = "data-[disabled]:text-muted-foreground";
const ITEMS: RowAction[] = [
  { key: "up", label: "Move up", disabled: true },
  { key: "move", label: "Move to…", disabled: true, submenu: () => null },
  { key: "tick", label: "Show times", disabled: true, checked: true },
  { key: "delete", label: "Delete", icon: Trash2, destructive: true, disabled: true },
];

// A right-click menu is placed by DOMRect.fromRect, which jsdom has not.
beforeAll(installRowStubs);
afterAll(() => void vi.unstubAllGlobals());
afterEach(cleanup);

describe("a greyed row in a menu", () => {
  const isGreyed = (row: HTMLElement) => {
    expect(row).toHaveAttribute("data-disabled");
    expect(row).toHaveClass(GREYED);
    expect(row.className).not.toMatch(/\bopacity-/);
  };
  const rows = () => [
    screen.getByRole("menuitem", { name: "Move up" }),
    screen.getByRole("menuitem", { name: "Move to…" }),
    screen.getByRole("menuitemcheckbox", { name: "Show times" }),
    screen.getByRole("menuitem", { name: "Delete" }),
  ];

  it("is greyed by its text's colour in a menu that a button opens", async () => {
    render(<RowActionsDropdown items={ITEMS} trigger={<button type="button">More</button>} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "More" }), { key: "Enter" });
    await act(async () => {});
    rows().forEach(isGreyed);
  });

  it("is greyed the same way in a right-click menu", async () => {
    render(<RowActionsContextMenu items={ITEMS}><div>Row</div></RowActionsContextMenu>);
    fireEvent.contextMenu(screen.getByText("Row"));
    await act(async () => {});
    rows().forEach(isGreyed);
  });

  it.each(["src/components/ui/dropdown-menu.tsx", "src/components/ui/context-menu.tsx", "src/components/RowActionsMenu.tsx"])(
    "has no opacity for it anywhere in %s, its radio rows and the phone's sheet included",
    (file) => {
      const source = readFileSync(file, "utf8");
      expect(source).toMatch(/disabled\]?:text-muted-foreground/);
      expect(source).not.toMatch(/disabled\]?:opacity-/);
    },
  );
});

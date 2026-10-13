/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FolderTree } from "@/components/sidebar/recent-chats/FolderTree";
import { SIDEBAR_ROW_DOTS_FOCUS } from "@/components/sidebar/recent-chats/list-classes";
import type { UseChatFolders } from "@/hooks/useChatFolders";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

/**
 * Where the keyboard ring is drawn, so that it can be seen (WCAG 2.4.7,
 * 1.4.11; the 2026-10-13 review of the audit's fixes):
 *
 * - a menu item's focus was its --accent fill alone, 1.2:1 on --popover in
 *   light and 1.0:1 in dark: the item now keeps the global ring, 2px inside;
 * - a sidebar row's ring stood 1px outside it, and the chat list's opaque
 *   sticky date headings and the rows' neighbours cut it to two side bars:
 *   it is now drawn inside every sidebar row (index.css);
 * - a row's hover dots, where a row's menu gives focus back, drew no ring at
 *   all (`focus:outline-none`): the ring now circles the dots.
 *
 * jsdom draws nothing, so these pin the classes and the rule that draw it;
 * focus-ring-contrast.test.ts measures the colours.
 */

const css = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8");

function classes(el: Element): string[] {
  return (el.getAttribute("class") ?? "").split(/\s+/);
}

/** The ring is the global one (no `outline-none` to hide it), inset 2px. */
function expectInsetRing(el: Element) {
  expect(classes(el), el.textContent ?? "").toContain("focus-visible:outline-offset-[-2px]");
  expect(classes(el), el.textContent ?? "").not.toContain("outline-none");
}

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a menu item's keyboard focus", () => {
  it("is the global ring inside the item, on every kind of dropdown item", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Plain</DropdownMenuItem>
          <DropdownMenuCheckboxItem checked>Checkbox</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="a">
            <DropdownMenuRadioItem value="a">Radio</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expectInsetRing(screen.getByRole("menuitem", { name: "Plain" }));
    expectInsetRing(screen.getByRole("menuitemcheckbox", { name: "Checkbox" }));
    expectInsetRing(screen.getByRole("menuitemradio", { name: "Radio" }));
    expectInsetRing(screen.getByRole("menuitem", { name: "More" }));
  });

  it("is the same on every kind of right-click item", () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger>Row</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Plain</ContextMenuItem>
          <ContextMenuCheckboxItem checked>Checkbox</ContextMenuCheckboxItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger>More</ContextMenuSubTrigger>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("Row"), { button: 2, clientX: 10, clientY: 10 });
    expectInsetRing(screen.getByRole("menuitem", { name: "Plain" }));
    expectInsetRing(screen.getByRole("menuitemcheckbox", { name: "Checkbox" }));
    expectInsetRing(screen.getByRole("menuitem", { name: "More" }));
  });
});

describe("a sidebar row's keyboard focus", () => {
  it("is drawn inside every sidebar row, so the sticky headings and the neighbours cannot cut it", () => {
    const rule = css.match(/\n {2}\[data-sidebar-navigation-row\]:focus-visible,\n {2}\[data-sidebar-navigation-row\] :focus-visible \{([^}]*)\}/);
    expect(rule, "the sidebar rows' ring rule").not.toBeNull();
    expect(rule![1]).toMatch(/outline-offset:\s*-2px;/);
  });

  it("follows a chat row's corner, and circles the row's dots, which had no ring", () => {
    render(<ChatRowsHarness rows={[chatSession("agent:main:chat:alpha", "Alpha chat")]} />);
    const open = screen.getByRole("button", { name: "Alpha chat" });
    expect(open.closest("[data-sidebar-navigation-row]")).not.toBeNull();
    expect(classes(open)).toContain("rounded-[8px]");
    const dots = screen.getByRole("button", { name: "Alpha chat chat actions" });
    expect(dots.closest("[data-sidebar-navigation-row]")).not.toBeNull();
    expect(classes(dots)).not.toContain("focus:outline-none");
    for (const token of SIDEBAR_ROW_DOTS_FOCUS.split(" ")) expect(classes(dots)).toContain(token);
    // The ring is drawn round the dots' circle, the button's one span.
    expect(SIDEBAR_ROW_DOTS_FOCUS).toContain("[&:focus-visible>span]:outline-[hsl(var(--focus-ring))]");
    expect([...dots.children].map((child) => child.tagName)).toEqual(["SPAN"]);
  });

  it("does the same on a folder's row and its dots", () => {
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };
    render(<FolderTree folders={folders} rowsByFolder={new Map()} renderChatRow={() => null} />);
    const folder = screen.getByRole("button", { name: /^Work/, expanded: true });
    expect(folder.closest("[data-sidebar-navigation-row]")).not.toBeNull();
    expect(classes(folder)).toContain("rounded-[8px]");
    const dots = screen.getByRole("button", { name: "Work folder actions" });
    expect(classes(dots)).not.toContain("focus:outline-none");
    for (const token of SIDEBAR_ROW_DOTS_FOCUS.split(" ")) expect(classes(dots)).toContain(token);
  });
});

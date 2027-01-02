/** @vitest-environment jsdom */

/**
 * The chat row's right-click menu is reliable (private-repo/1p/plans/ui-shell/ B41).
 *
 * The operator saw the browser's own menu on some right-clicks. The cause:
 * RowActionsContextMenu renders the bare row, with no trigger, when it is
 * handed an empty list, and the rows handed it one in three cases -- a busy
 * row, the Engram chat (no actions of its own), and in selection mode every
 * row that was not selected. Every row now has a non-empty list
 * (chatRowMenuItems), so the one handler on the row root, Radix's trigger,
 * takes the right-click on every part of it.
 */
import { readFileSync } from "node:fs";
import { cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PinnedChatsSection } from "@/components/sidebar/recent-chats/PinnedChatsSection";
import type { ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

const ALPHA = chatSession("agent:main:chat:alpha", "Alpha chat");
const BETA = chatSession("agent:main:chat:beta", "Beta chat");
const ENGRAM = chatSession("agent:engram:main", "Engram memory");

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Right-clicks `target` and returns whether the page's default menu was stopped. */
function rightClick(target: Element): boolean {
  const event = createEvent.contextMenu(target, { button: 2, clientX: 40, clientY: 12 });
  fireEvent(target, event);
  return event.defaultPrevented;
}

function rowOf(title: string): HTMLElement {
  return screen.getByTitle(title).closest("[data-sidebar-navigation-row]") as HTMLElement;
}

/** Whether `after` comes after `before` in the row. */
function follows(before: Element | null, after: Element | null): boolean {
  return !!before && !!after && (before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** The row Sidekick's panel had before the sidebar's rows took two lines: 32px, the count and the title. */
function expectOneLine(title: string, count: string): void {
  const row = rowOf(title);
  const button = screen.getByTitle(title);
  expect(row).toHaveClass("h-8");
  expect(row).not.toHaveClass("h-14");
  expect(button).toHaveClass("gap-1.5");
  expect(button.firstElementChild).toHaveAttribute("data-sidebar-chat-unread-badge");
  expect(button.firstElementChild).toHaveTextContent(count);
  expect(row.querySelector("[data-entry-picture], [data-sidebar-chat-line-two], [data-sidebar-chat-time]")).toBeNull();
}

function openMenu(): HTMLElement {
  return screen.getByRole("menu");
}

describe("a chat row's right-click (B41)", () => {
  it.each([
    ["the title", () => screen.getByText("Alpha chat")],
    ["the pin", () => rowOf("Alpha chat").querySelector("[data-sidebar-chat-pin]") as Element],
    ["the row's own padding", () => rowOf("Alpha chat")],
    ["the hover dots", () => screen.getByRole("button", { name: "Alpha chat chat actions" })],
  ])("on %s stops the browser's menu and opens the row's", (_part, target) => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} pinnedKeys={[ALPHA.key]} projectOrganisation draggable />);

    // Drag is armed on every row here: the right-click is unaffected.
    expect(rowOf("Alpha chat")).toHaveAttribute("draggable", "true");
    expect(rightClick(target())).toBe(true);
    expect(within(openMenu()).getByRole("menuitem", { name: "Select" })).toBeInTheDocument();
  });

  it("in selection mode, on a row that is not selected, offers Select this chat and Cancel selection", () => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} initialSelected={[ALPHA.key]} />);

    expect(rightClick(screen.getByText("Beta chat"))).toBe(true);
    const menu = openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Select this chat" }));
    expect(screen.getByTestId("selection")).toHaveTextContent(`${ALPHA.key},${BETA.key}`);
  });

  it("in selection mode, on the checkbox and on a selected row, opens the selection's menu, whose Cancel selection leaves it", () => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} initialSelected={[ALPHA.key]} />);

    expect(rightClick(screen.getByRole("button", { name: "Select Alpha chat" }))).toBe(true);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Cancel selection" }));
    expect(screen.getByTestId("selection")).toHaveTextContent("off");
  });

  it("in selection mode, on a running row, still opens a menu, with Select this chat greyed", () => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} initialSelected={[ALPHA.key]} runningKeys={[BETA.key]} />);

    expect(rightClick(screen.getByText("Beta chat"))).toBe(true);
    const select = within(openMenu()).getByRole("menuitem", { name: /Select this chat/ });
    expect(select).toHaveAttribute("data-disabled");
    expect(select).toHaveTextContent("Running");
  });

  it("on a busy row stops the browser's menu and shows one disabled line", () => {
    render(<ChatRowsHarness rows={[ALPHA]} busyKeys={[ALPHA.key]} />);

    expect(rightClick(screen.getByText("Alpha chat"))).toBe(true);
    const items = within(openMenu()).getAllByRole("menuitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Working…");
    expect(items[0]).toHaveAttribute("data-disabled");
  });

  it("on the Engram chat, which has no actions, stops the browser's menu and says so", () => {
    render(<ChatRowsHarness rows={[ENGRAM]} />);

    expect(rightClick(screen.getByText("Engram memory"))).toBe(true);
    const items = within(openMenu()).getAllByRole("menuitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("No actions for this chat");
  });
});

describe("a pinned row's right-click (B41)", () => {
  function renderPinned(
    selection: { mode: boolean; selected?: string[] } = { mode: false },
    pins: TaggedSessionRow[] = [ALPHA, BETA],
    oneLine = false,
  ) {
    const ctx = {
      oneLine,
      activeKey: null,
      activeKeyLookup: new Set<string>(),
      liveCallKeys: new Set<string>(),
      effectivePinnedKeys: new Set(pins.map((pin) => pin.key)),
      selectedKeys: new Set(selection.selected ?? []),
      busyKeys: new Set<string>(),
      draggedChatKeys: [],
      selectionMode: selection.mode,
      selectionActions: [{ key: "cancel-selection", label: "Cancel selection", onSelect: vi.fn() }],
      rename: { editingKey: null, value: "", inputRef: { current: null }, setValue: vi.fn(), onKeyDown: vi.fn(), onBlur: vi.fn() },
      menuClosedAtRef: { current: 0 },
      folderActionFor: () => ({ key: "folder-picker", label: "Move to folder…", disabled: true }),
      projectActionFor: () => ({ key: "project-picker", label: "Move to project…", disabled: true }),
      canDragChat: () => true,
      beginChatDrag: vi.fn(),
      setDraggedChatKeys: vi.fn(),
      onMenuAction: vi.fn(),
      openSession: vi.fn(),
      beginSelectionMode: vi.fn(async () => {}),
      selectChat: vi.fn(),
      cancelSelection: vi.fn(),
      clickSelection: vi.fn(),
      beginSelectionDrag: vi.fn(),
      continueSelectionDrag: vi.fn(),
      beginSelectionLongPress: vi.fn(),
      moveSelectionLongPress: vi.fn(),
      takeLongPressContextMenu: vi.fn(() => false),
      takeLongPressClick: vi.fn(() => false),
      projectOrganisation: true,
    } satisfies ChatRowContext;
    const folders = {
      pinnedMode: "expanded",
      pinnedOrder: [],
      setPinnedMode: vi.fn(),
      setPinnedOrder: vi.fn(),
    } as never;
    render(
      <MemoryRouter>
        <PinnedChatsSection
          rowCtx={ctx}
          pinnedSessions={pins}
          pinKeysInOrder={pins.map((pin) => pin.key)}
          visiblePins={pins}
          draggedUnpinnedChatKeys={[]}
          pinnedDropTarget={null}
          setPinnedDropTarget={vi.fn()}
          pinnedModeLabel="All"
          nextPinnedMode="minimized"
          folders={folders}
          filterAgentName=""
          pinChats={vi.fn(async () => {})}
          pinnedPositionActions={() => []}
          clearSelection={vi.fn()}
          selectionBusyAction={null}
        />
      </MemoryRouter>,
    );
    return ctx;
  }

  it("draws the pin muted at the right of the title, before the time", () => {
    renderPinned();
    const button = screen.getByTitle("Alpha chat");
    const pin = button.querySelector("[data-sidebar-chat-pin]");
    expect(pin).toHaveClass("text-muted-foreground");
    expect(follows(button.querySelector("[data-sidebar-chat-title]"), pin)).toBe(true);
    expect(follows(pin, button.querySelector("[data-sidebar-chat-time]"))).toBe(true);
    expect(screen.getByText("Pinned").className).not.toMatch(/uppercase|tracking-wider/);
  });

  it.each([
    ["the title", () => screen.getByText("Alpha chat")],
    ["the pin", () => rowOf("Alpha chat").querySelector("[data-sidebar-chat-pin]") as Element],
    ["the row's own padding", () => rowOf("Alpha chat")],
  ])("on %s opens the row's menu", (_part, target) => {
    renderPinned();
    expect(rightClick(target())).toBe(true);
    expect(within(openMenu()).getByRole("menuitem", { name: "Select" })).toBeInTheDocument();
  });

  it("shows an unread pin's count in a pill on line two under its semibold title, and a read pin none", () => {
    const unread = chatSession("agent:main:chat:gamma", "Gamma chat", { unread: true, unreadAgentCount: 2 } as never);
    renderPinned({ mode: false }, [ALPHA, unread]);

    const button = screen.getByTitle("Gamma chat");
    const pill = button.querySelector("[data-sidebar-chat-unread-badge]");
    expect(pill?.closest("[data-sidebar-chat-line-two]")).not.toBeNull();
    expect(pill).toHaveTextContent("2");
    expect(pill).toHaveAttribute("aria-hidden", "true");
    expect(button).toHaveClass("font-semibold");
    expect(within(button).getByText("2 unread agent messages")).toHaveClass("sr-only");

    expect(screen.getByTitle("Alpha chat").querySelector("[data-sidebar-chat-unread-badge]")).toBeNull();
  });

  it("is one line in Sidekick's panel, its count before the title and the pin last", () => {
    const unread = chatSession("agent:main:chat:gamma", "Gamma chat", { unread: true, unreadAgentCount: 2 } as never);
    renderPinned({ mode: false }, [unread], true);
    expectOneLine("Gamma chat", "2");
    const button = screen.getByTitle("Gamma chat");
    expect(button.lastElementChild).toBe(button.querySelector("[data-sidebar-chat-pin]"));
  });

  it("in selection mode, on a row that is not selected, offers Select this chat and Cancel selection", () => {
    const ctx = renderPinned({ mode: true, selected: [ALPHA.key] });
    expect(rightClick(screen.getByText("Beta chat"))).toBe(true);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Select this chat" }));
    expect(ctx.selectChat).toHaveBeenCalledWith(BETA.key);
  });
});

describe("the row's look", () => {
  it("is one line in Sidekick's panel, as it was: 32px, the count before the title, no picture and no time", () => {
    const unread = chatSession("agent:main:chat:gamma", "Gamma chat", { unread: true, unreadAgentCount: 3 } as never);
    render(<ChatRowsHarness rows={[unread]} oneLine />);
    expectOneLine("Gamma chat", "3");
  });

  it("is one line exactly where the list is Sidekick's", () => {
    // The whole list is too heavy to mount here, so its one line is read from the source.
    const list = readFileSync("src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "utf8");
    expect(list).toContain("oneLine: Boolean(sidekick),");
  });

  it("is a 56px row with 9px corners, led by the chat's picture; an unread one has its count on line two", () => {
    const unread = chatSession("agent:main:chat:gamma", "Gamma chat", { unread: true, unreadAgentCount: 3 } as never);
    render(<ChatRowsHarness rows={[ALPHA, unread]} />);

    const row = rowOf("Alpha chat");
    expect(row).toHaveClass("h-14", "py-px", "bg-clip-content", "rounded-[9px]", "hover:bg-sidebar-accent");
    expect(row.className).not.toContain("rounded-l-full");
    expect(screen.getByTitle("Alpha chat")).toHaveClass("text-sm", "font-normal");
    expect(screen.getByTitle("Alpha chat").firstElementChild).toHaveAttribute("data-entry-picture", "letters");
    expect(row.querySelector("[data-sidebar-chat-unread-badge]")).toBeNull();

    // Unread: the semibold title, its count in the opaque primary pill at the
    // right of line two; the words follow the title, so the row is read title first.
    const gamma = rowOf("Gamma chat");
    const button = screen.getByTitle("Gamma chat");
    expect(gamma).toHaveAttribute("data-sidebar-chat-unread", "true");
    expect(button).toHaveClass("font-semibold");
    const pill = gamma.querySelector("[data-sidebar-chat-unread-badge]");
    expect(pill?.parentElement).toHaveAttribute("data-sidebar-chat-line-two");
    expect(pill?.parentElement?.lastElementChild).toBe(pill);
    expect(pill).toHaveTextContent("3");
    expect(pill).toHaveClass(...COUNT_CIRCLE_FILL.split(" "), "rounded-full");
    expect(pill).not.toHaveClass("bg-primary", "text-primary-foreground");
    expect(pill?.className).not.toMatch(/opacity|\/\d/);
    const words = within(gamma).getByText("3 unread agent messages");
    expect(words).toHaveClass("sr-only");
    expect(button.textContent?.indexOf("Gamma chat")).toBeLessThan(button.textContent?.indexOf("unread agent") ?? -1);
  });

  it("caps the pill at 99+ and draws none for a count it does not have", () => {
    const many = chatSession("agent:main:chat:many", "Many chat", { unread: true, unreadAgentCount: 140 } as never);
    const uncounted = chatSession("agent:main:chat:none", "Uncounted chat", { unread: true, unreadAgentCount: undefined } as never);
    render(<ChatRowsHarness rows={[many, uncounted]} />);

    expect(rowOf("Many chat").querySelector("[data-sidebar-chat-unread-badge]")).toHaveTextContent("99+");
    expect(rowOf("Uncounted chat").querySelector("[data-sidebar-chat-unread-badge]")).toBeNull();
    expect(screen.getByTitle("Uncounted chat")).toHaveClass("font-semibold");
  });

  it("drops the pill on the open chat, which is never counted unread", () => {
    const open = chatSession("agent:main:chat:open", "Open chat", { unread: true, unreadAgentCount: 4 } as never);
    render(<ChatRowsHarness rows={[open]} activeKey={open.key.toLowerCase()} />);

    expect(rowOf("Open chat").querySelector("[data-sidebar-chat-unread-badge]")).toBeNull();
    expect(screen.getByTitle("Open chat")).toHaveClass("font-medium");
  });

  it("marks the open chat in the Active tone at medium weight", () => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} activeKey={ALPHA.key.toLowerCase()} />);

    expect(rowOf("Alpha chat")).toHaveClass("bg-sidebar-primary", "text-sidebar-primary-foreground");
    expect(screen.getByTitle("Alpha chat")).toHaveClass("font-medium");
    expect(rowOf("Beta chat")).not.toHaveClass("bg-sidebar-primary");
  });

  it("shows upright dots at the end of line two as a 44px target on touch without changing desktop", () => {
    const unread = chatSession("agent:main:chat:gamma", "Gamma chat", { unread: true, unreadAgentCount: 3 } as never);
    render(<ChatRowsHarness rows={[ALPHA, unread]} />);

    const dots = screen.getByRole("button", { name: "Gamma chat chat actions" });
    // Desktop hover classes stay intact.
    expect(dots).toHaveClass("opacity-0", "group-hover:opacity-100", "bg-gradient-to-r", "top-px", "bottom-px");
    // Coarse-pointer (phone) classes make the dots visible, upright, and a 44x44 tap target anchored at the row's bottom right.
    expect(dots).toHaveClass(
      "[@media(pointer:coarse)]:opacity-100",
      "[@media(pointer:coarse)]:bg-none",
      "[@media(pointer:coarse)]:top-auto",
      "[@media(pointer:coarse)]:h-11",
      "[@media(pointer:coarse)]:w-11",
    );
    const span = dots.firstElementChild as HTMLElement;
    expect(dots.children).toHaveLength(1);
    expect(span.tagName).toBe("SPAN");
    const icons = [...span.querySelectorAll("svg")];
    expect(icons).toHaveLength(2);
    expect(icons[0]).toHaveClass("lucide-ellipsis", "[@media(pointer:coarse)]:hidden");
    expect(icons[1]).toHaveClass("lucide-ellipsis-vertical", "hidden", "[@media(pointer:coarse)]:block");

    // Line two reserves room only on touch when the row carries an actions button, keeping the unread pill last.
    const lineTwo = rowOf("Gamma chat").querySelector("[data-sidebar-chat-line-two]")!;
    expect(lineTwo).toHaveClass("[@media(pointer:coarse)]:group-has-[[data-sidebar-chat-action]]:pr-3.5");
  });

  it("drops the row dots while selecting and leaves one-line Sidekick rows without the phone target", () => {
    render(<ChatRowsHarness rows={[ALPHA, BETA]} initialSelected={[ALPHA.key]} />);
    expect(screen.queryByRole("button", { name: /chat actions$/ })).toBeNull();

    cleanup();
    render(<ChatRowsHarness rows={[ALPHA]} oneLine />);
    const dots = screen.getByRole("button", { name: "Alpha chat chat actions" });
    expect(dots.className).not.toContain("[@media(pointer:coarse)]:h-11");
    expect(dots.className).not.toContain("[@media(pointer:coarse)]:opacity-100");
  });
});

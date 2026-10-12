/** @vitest-environment jsdom */

import { createRef } from "react";
import { act, cleanup, createEvent, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderChatRow, type ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import { togglesLeadHelpers, useLeadHelperCollapse } from "@/components/sidebar/recent-chats/lead-helper-collapse";
import type { TaggedSessionRow } from "@/monitors/hooks";

afterEach(() => cleanup());

const LEAD_KEY = "agent:main:chat:Lead";
const OPEN_LEAD = LEAD_KEY.toLowerCase();

function rowContext(overrides: Partial<ChatRowContext> = {}): ChatRowContext {
  return {
    activeKey: OPEN_LEAD,
    activeKeyLookup: new Set(),
    liveCallKeys: new Set(),
    effectivePinnedKeys: new Set(),
    selectedKeys: new Set(),
    busyKeys: new Set(),
    draggedChatKeys: [],
    selectionMode: false,
    selectionActions: [],
    rename: {
      editingKey: null,
      value: "",
      inputRef: createRef<HTMLInputElement>(),
      setValue: vi.fn(),
      onKeyDown: vi.fn(),
      onBlur: vi.fn(),
    },
    menuClosedAtRef: { current: 0 },
    folderActionFor: () => ({ label: "Folder", onSelect: vi.fn() }) as unknown as ReturnType<ChatRowContext["folderActionFor"]>,
    projectActionFor: () => ({ label: "Project", onSelect: vi.fn() }) as unknown as ReturnType<ChatRowContext["projectActionFor"]>,
    canDragChat: () => false,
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
    projectOrganisation: false,
    ...overrides,
  };
}

const LEAD: TaggedSessionRow = {
  key: LEAD_KEY,
  kind: "direct",
  label: "Lead chat",
  updatedAt: Date.parse("2026-09-16T10:00:00.000Z"),
  agentId: "main",
  unread: false,
  unreadAgentCount: 0,
} as unknown as TaggedSessionRow;

/** The row's own button: the one a click or a keypress lands on. Its title is
 *  the chat's name; the select button (selection mode only) is "Select ..." and the menu's button
 *  carries an aria-label instead. */
function leadButton(): HTMLElement {
  return screen.getByTitle("Lead chat");
}

describe("which row folds the helper list", () => {
  it("folds when the clicked row is the open lead the list hangs off", () => {
    expect(togglesLeadHelpers(LEAD_KEY, { activeKey: OPEN_LEAD, anchorKey: OPEN_LEAD, helperCount: 3 })).toBe(true);
    // Keys arrive in whatever case the URL carried them.
    expect(togglesLeadHelpers(LEAD_KEY.toUpperCase(), { activeKey: OPEN_LEAD, anchorKey: LEAD_KEY, helperCount: 1 })).toBe(true);
  });

  it("never folds on another row: another lead, a helper, a plain chat", () => {
    expect(togglesLeadHelpers("agent:main:chat:other", { activeKey: OPEN_LEAD, anchorKey: OPEN_LEAD, helperCount: 3 })).toBe(false);
    expect(togglesLeadHelpers("agent:main:subagent:a", { activeKey: OPEN_LEAD, anchorKey: OPEN_LEAD, helperCount: 3 })).toBe(false);
  });

  it("never folds a lead with nothing under it, or a row with no chat open", () => {
    expect(togglesLeadHelpers(LEAD_KEY, { activeKey: OPEN_LEAD, anchorKey: OPEN_LEAD, helperCount: 0 })).toBe(false);
    expect(togglesLeadHelpers(LEAD_KEY, { activeKey: null, anchorKey: null, helperCount: 3 })).toBe(false);
  });

  it("never folds the stand-in row that holds an open helper's parent", () => {
    // The helper is open; the list hangs off the root's row, which is not the
    // open chat, so that row opens the root as it always did.
    expect(togglesLeadHelpers(LEAD_KEY, {
      activeKey: "agent:main:subagent:a",
      anchorKey: OPEN_LEAD,
      helperCount: 3,
    })).toBe(false);
  });
});

describe("the fold's state", () => {
  it("folds the open lead and unfolds it on the next toggle", () => {
    const { result } = renderHook(({ open }) => useLeadHelperCollapse(open), {
      initialProps: { open: OPEN_LEAD },
    });
    expect(result.current.isCollapsed(LEAD_KEY)).toBe(false);
    act(() => result.current.toggle(LEAD_KEY));
    expect(result.current.isCollapsed(LEAD_KEY)).toBe(true);
    expect(result.current.collapsedKey).toBe(OPEN_LEAD);
    act(() => result.current.toggle(LEAD_KEY));
    expect(result.current.isCollapsed(LEAD_KEY)).toBe(false);
    expect(result.current.collapsedKey).toBeNull();
  });

  it("holds the fold against one lead only: another row's key folds nothing", () => {
    const { result } = renderHook(({ open }) => useLeadHelperCollapse(open), {
      initialProps: { open: OPEN_LEAD },
    });
    act(() => result.current.toggle("agent:main:chat:other"));
    expect(result.current.isCollapsed("agent:main:chat:other")).toBe(false);
    expect(result.current.collapsedKey).toBeNull();
  });

  it("clears the fold when the open chat changes, and does not carry it back", () => {
    const { result, rerender } = renderHook(({ open }) => useLeadHelperCollapse(open), {
      initialProps: { open: OPEN_LEAD },
    });
    act(() => result.current.toggle(LEAD_KEY));
    expect(result.current.isCollapsed(LEAD_KEY)).toBe(true);
    rerender({ open: "agent:main:chat:second" });
    expect(result.current.isCollapsed("agent:main:chat:second")).toBe(false);
    expect(result.current.collapsedKey).toBeNull();
    // Back to the first lead: a fold belongs to the visit, not to the chat.
    rerender({ open: OPEN_LEAD });
    expect(result.current.isCollapsed(LEAD_KEY)).toBe(false);
  });
});

describe("the open lead's row", () => {
  it("says its helper list is open, and shows no hidden-helper mark", () => {
    render(<>{renderChatRow(LEAD, rowContext({
      helperToggle: { key: OPEN_LEAD, expanded: true, hiddenCount: 3 },
    }))}</>);
    expect(leadButton()).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector("[data-sidebar-chat-helpers-hidden]")).toBeNull();
  });

  it("says its helper list is folded, and counts what is behind the fold", () => {
    render(<>{renderChatRow(LEAD, rowContext({
      helperToggle: { key: OPEN_LEAD, expanded: false, hiddenCount: 3 },
    }))}</>);
    expect(leadButton()).toHaveAttribute("aria-expanded", "false");
    const mark = document.querySelector("[data-sidebar-chat-helpers-hidden]");
    expect(mark?.textContent).toContain("3");
    expect(screen.getByText("3 helper chats hidden")).toBeTruthy();
  });

  it("folds through the list's own open path on a click", () => {
    const openSession = vi.fn();
    render(<>{renderChatRow(LEAD, rowContext({
      openSession,
      helperToggle: { key: OPEN_LEAD, expanded: true, hiddenCount: 2 },
    }))}</>);
    fireEvent.click(leadButton());
    expect(openSession).toHaveBeenCalledWith(LEAD_KEY, expect.anything());
  });

  it("folds on Enter and on Space, and swallows the key's own activation", () => {
    for (const key of ["Enter", " "]) {
      const openSession = vi.fn();
      render(<>{renderChatRow(LEAD, rowContext({
        openSession,
        helperToggle: { key: OPEN_LEAD, expanded: true, hiddenCount: 2 },
      }))}</>);
      const event = createEvent.keyDown(leadButton(), { key });
      fireEvent(leadButton(), event);
      expect(openSession).toHaveBeenCalledWith(LEAD_KEY, expect.anything());
      // Without this the button would click itself a moment later and fold
      // the list straight back.
      expect(event.defaultPrevented).toBe(true);
      cleanup();
    }
  });

  it("leaves every other row exactly as it was: no state, no mark, no key handler", () => {
    const openSession = vi.fn();
    render(<>{renderChatRow(LEAD, rowContext({
      openSession,
      activeKey: "agent:main:chat:second",
      helperToggle: { key: "agent:main:chat:second", expanded: false, hiddenCount: 4 },
    }))}</>);
    expect(leadButton()).not.toHaveAttribute("aria-expanded");
    expect(document.querySelector("[data-sidebar-chat-helpers-hidden]")).toBeNull();
    const event = createEvent.keyDown(leadButton(), { key: "Enter" });
    fireEvent(leadButton(), event);
    expect(openSession).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    // The click still opens the chat, as it always did.
    fireEvent.click(leadButton());
    expect(openSession).toHaveBeenCalledWith(LEAD_KEY, expect.anything());
  });
});

describe("revealing the open lead's whole helper list", () => {
  it("reveals one lead, reads it by any case, and forgets it when the open chat changes", () => {
    const { result, rerender } = renderHook(({ active }: { active: string }) => useLeadHelperCollapse(active), {
      initialProps: { active: OPEN_LEAD },
    });
    expect(result.current.revealedKey).toBeNull();
    expect(result.current.isRevealed(LEAD_KEY)).toBe(false);

    act(() => result.current.reveal(LEAD_KEY));
    expect(result.current.revealedKey).toBe(OPEN_LEAD);
    expect(result.current.isRevealed(LEAD_KEY)).toBe(true);
    expect(result.current.isRevealed(OPEN_LEAD)).toBe(true);
    // The fold is untouched by the reveal.
    expect(result.current.collapsedKey).toBeNull();

    rerender({ active: "agent:main:chat:other" });
    expect(result.current.revealedKey).toBeNull();
    expect(result.current.isRevealed(LEAD_KEY)).toBe(false);
  });
});

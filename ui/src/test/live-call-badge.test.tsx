/** @vitest-environment jsdom */

import { createRef } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LIVE_CALL_BADGE_LABEL, LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { renderChatRow, type ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import type { TaggedSessionRow } from "@/monitors/hooks";

afterEach(() => cleanup());

function rowContext(overrides: Partial<ChatRowContext> = {}): ChatRowContext {
  return {
    activeKey: null,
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
    folderActionFor: () => ({ label: "Folder", onSelect: vi.fn() }) as unknown as ChatRowContext["folderActionFor"] extends (...args: never[]) => infer R ? R : never,
    projectActionFor: () => ({ label: "Project", onSelect: vi.fn() }) as unknown as ChatRowContext["projectActionFor"] extends (...args: never[]) => infer R ? R : never,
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

const SESSION: TaggedSessionRow = {
  key: "agent:main:Phone-1",
  kind: "direct",
  label: "Clinic call",
  updatedAt: Date.parse("2026-09-03T10:00:00.000Z"),
  agentId: "main",
  unread: false,
  unreadAgentCount: 0,
} as unknown as TaggedSessionRow;

describe("LiveCallBadge", () => {
  it("is an image named for a screen reader when it stands alone", () => {
    render(<LiveCallBadge />);
    const badge = screen.getByRole("img", { name: LIVE_CALL_BADGE_LABEL });
    expect(badge.querySelector(".live-call-pulse")).not.toBeNull();
    expect(badge.querySelector("svg")?.closest("[aria-hidden=\"true\"]")).not.toBeNull();
  });

  it("uses its visible text as the name when it has one, and still says what it is", () => {
    render(<LiveCallBadge text="Live call" />);
    expect(screen.queryByRole("img")).toBeNull();
    const badge = document.querySelector("[data-live-call-badge]");
    expect(badge).toHaveTextContent("Live call");
    expect(badge).toHaveTextContent(LIVE_CALL_BADGE_LABEL.toLowerCase());
  });
});

describe("the sidebar chat row", () => {
  it("shows the pulsing glyph on a chat with a live telephone call, matching keys case-insensitively", () => {
    render(<>{renderChatRow(SESSION, rowContext({ liveCallKeys: new Set(["agent:main:phone-1"]) }))}</>);
    const row = document.querySelector("[data-sidebar-navigation-row]");
    expect(row).toHaveAttribute("data-sidebar-chat-live-call", "true");
    expect(screen.getByRole("img", { name: LIVE_CALL_BADGE_LABEL })).toBeInTheDocument();
    // The row button is titled with the chat name; its actions button is "Clinic call chat actions".
    expect(screen.getByTitle("Clinic call")).toBeInTheDocument();
  });

  it("shows nothing extra on a chat without one", () => {
    render(<>{renderChatRow(SESSION, rowContext())}</>);
    const row = document.querySelector("[data-sidebar-navigation-row]");
    expect(row).not.toHaveAttribute("data-sidebar-chat-live-call");
    expect(screen.queryByRole("img", { name: LIVE_CALL_BADGE_LABEL })).toBeNull();
    expect(screen.queryByRole("img", { name: "Team room" })).toBeNull();
  });

  // Beside the live-call glyph because it is the same kind of mark on the same
  // line: the runtime's derived room marker, drawn only for a team room.
  it("marks a team room, and not a chat with one other side", () => {
    const { unmount } = render(<>{renderChatRow({ ...SESSION, room: "team" }, rowContext())}</>);
    expect(screen.getByRole("img", { name: "Team room" })).toBeInTheDocument();
    unmount();
    render(<>{renderChatRow({ ...SESSION, room: "shared" }, rowContext())}</>);
    expect(screen.queryByRole("img", { name: "Team room" })).toBeNull();
  });
});

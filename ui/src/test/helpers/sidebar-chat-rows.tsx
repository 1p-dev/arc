/**
 * A small chat list for row tests: real sidebar chat rows (ChatRow) driven by
 * the real selection gestures (useChatSelectionGestures), with the list's
 * selection state and its menu wiring reduced to what a row reaches. The real
 * list (SidebarRecentChats) is too heavy to mount for a row's behaviour.
 */
import { createRef, useMemo, useState } from "react";
import { vi } from "vitest";

import type { RowAction } from "@/components/RowActionsMenu";
import { renderChatRow, type ChatRowContext } from "@/components/sidebar/recent-chats/ChatRow";
import { useChatSelectionGestures } from "@/components/sidebar/recent-chats/useChatSelectionGestures";
import type { TaggedSessionRow } from "@/monitors/hooks";

/** jsdom has neither PointerEvent nor DOMRect.fromRect, which the row's long
 *  press and Radix's menu positioning read. */
export function installRowStubs(): void {
  class TestPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, props: PointerEventInit = {}) {
      super(type, props);
      this.pointerId = props.pointerId ?? 1;
      this.pointerType = props.pointerType ?? "mouse";
    }
  }
  class DOMRectStub {
    constructor(public x = 0, public y = 0, public width = 0, public height = 0) {}
    get top() { return this.y; }
    get left() { return this.x; }
    get right() { return this.x + this.width; }
    get bottom() { return this.y + this.height; }
    toJSON() { return this; }
    static fromRect(rect: Partial<DOMRectStub> = {}) {
      return new DOMRectStub(rect.x ?? 0, rect.y ?? 0, rect.width ?? 0, rect.height ?? 0);
    }
  }
  vi.stubGlobal("PointerEvent", TestPointerEvent);
  vi.stubGlobal("DOMRect", DOMRectStub);
}

export function chatSession(key: string, label: string, over: Partial<TaggedSessionRow> = {}): TaggedSessionRow {
  return {
    key,
    kind: "direct",
    label,
    updatedAt: Date.parse("2026-10-12T10:00:00.000Z"),
    agentId: key.split(":")[1] ?? "main",
    unread: false,
    unreadAgentCount: 0,
    ...over,
  } as unknown as TaggedSessionRow;
}

export interface ChatRowsHarnessProps {
  rows: TaggedSessionRow[];
  /** Lower-cased key of the open chat. */
  activeKey?: string | null;
  initialSelected?: string[];
  busyKeys?: string[];
  runningKeys?: string[];
  pinnedKeys?: string[];
  projectOrganisation?: boolean;
  /** Sidekick's panel. */
  oneLine?: boolean;
  canChangePicture?: boolean;
  draggable?: boolean;
  openSession?: ChatRowContext["openSession"];
  onMenuAction?: ChatRowContext["onMenuAction"];
}

/** Renders the rows; `data-testid="selection"` reads "off" or the selected keys. */
export function ChatRowsHarness({
  rows,
  activeKey = null,
  initialSelected,
  busyKeys = [],
  runningKeys = [],
  pinnedKeys = [],
  projectOrganisation = false,
  oneLine,
  canChangePicture,
  draggable = false,
  openSession = vi.fn(),
  onMenuAction,
}: ChatRowsHarnessProps) {
  const [selectionMode, setSelectionMode] = useState(!!initialSelected);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set(initialSelected ?? []));
  const byKey = useMemo(() => new Map(rows.map((row) => [row.key, row])), [rows]);
  const available = useMemo(() => new Set(rows.map((row) => row.key)), [rows]);
  const running = useMemo(() => new Set(runningKeys.map((key) => key.toLowerCase())), [runningKeys]);
  const gestures = useChatSelectionGestures({
    displayedSessions: rows,
    displayedSessionsByKey: byKey,
    activeKeyLookup: running,
    availableSessionKeys: available,
    scopeIdentity: "scope",
    selectionMode,
    selectionBusyAction: null,
    setSelectedKeys,
    setSelectionMode,
    setDraggedChatKeys: () => {},
    setDeleteSelectionOpen: () => {},
  });
  // The list's beginSelectionMode, less its running-chat check.
  const beginSelectionMode = async (sessionKey: string) => {
    gestures.selectionAnchorRef.current = sessionKey;
    setSelectedKeys(new Set([sessionKey]));
    setSelectionMode(true);
  };
  const selectionActions: RowAction[] = [
    { key: "hide-selection", label: "Hide All", onSelect: vi.fn() },
    { key: "cancel-selection", label: "Cancel selection", separatorBefore: true, onSelect: gestures.clearSelection },
  ];
  const ctx: ChatRowContext = {
    oneLine,
    canChangePicture,
    activeKey,
    activeKeyLookup: running,
    liveCallKeys: new Set(),
    effectivePinnedKeys: new Set(pinnedKeys),
    selectedKeys,
    busyKeys: new Set(busyKeys),
    draggedChatKeys: [],
    selectionMode,
    selectionActions,
    rename: {
      editingKey: null,
      value: "",
      inputRef: createRef<HTMLInputElement>(),
      setValue: vi.fn(),
      onKeyDown: vi.fn(),
      onBlur: vi.fn(),
    },
    menuClosedAtRef: { current: 0 },
    folderActionFor: () => ({ key: "folder-picker", label: "Move to folder…", disabled: true }),
    projectActionFor: () => ({ key: "project-picker", label: "Move to project…", disabled: true }),
    canDragChat: () => draggable,
    beginChatDrag: vi.fn(),
    setDraggedChatKeys: vi.fn(),
    onMenuAction: onMenuAction ?? ((action, key) => {
      if (action === "select") void beginSelectionMode(key);
    }),
    openSession,
    beginSelectionMode,
    selectChat: (sessionKey) => {
      gestures.selectionAnchorRef.current = sessionKey;
      gestures.setChatSelected(sessionKey, true);
    },
    cancelSelection: gestures.clearSelection,
    clickSelection: gestures.clickSelection,
    beginSelectionDrag: gestures.beginSelectionDrag,
    continueSelectionDrag: gestures.continueSelectionDrag,
    beginSelectionLongPress: gestures.beginSelectionLongPress,
    moveSelectionLongPress: gestures.moveSelectionLongPress,
    takeLongPressContextMenu: gestures.takeLongPressContextMenu,
    takeLongPressClick: gestures.takeLongPressClick,
    projectOrganisation,
  };
  return (
    <>
      {rows.map((row) => renderChatRow(row, ctx))}
      <output data-testid="selection">{selectionMode ? [...selectedKeys].join(",") : "off"}</output>
    </>
  );
}

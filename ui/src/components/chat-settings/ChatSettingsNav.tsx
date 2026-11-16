import { Fragment, type KeyboardEvent, type RefObject } from "react";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { menuItems } from "./chat-settings-address";
import type { ChatSettingsArea } from "./contract";
import { LabelledDivider } from "./LabelledDivider";
import {
  PHONE_AREA_LINE,
  PHONE_SECTIONS,
  PHONE_STRIP,
  PHONE_STRIP_TAB,
  RAIL_AREA_LINE,
  RAIL_LIST,
  RAIL_ROW,
} from "./frame-layout";

/** The keys that move between items, by the menu's direction: the next item, the one before, the first, the last. */
const MOVES: Record<"vertical" | "horizontal", Record<string, "next" | "previous" | "first" | "last">> = {
  vertical: { ArrowDown: "next", ArrowUp: "previous", Home: "first", End: "last" },
  // On a phone the areas are rows, so down and up go on to the next item too, as right and left do.
  horizontal: { ArrowRight: "next", ArrowLeft: "previous", ArrowDown: "next", ArrowUp: "previous", Home: "first", End: "last" },
};

/**
 * The modal's side menu, one flat list (Frank, 2026-11-16: "no more 'all chats \ this chat' switch ... a single list
 * with a divider showing the change", then "move settings / history pinned/add into tabs on the right for those
 * pages"): This chat's items (Compaction, Pinned items, Messages), then a labelled line, "All chats", and All chats'
 * items (Display, Security, Messages, Voice). No titles, no sub-lists: an item is a section, whose pages are tabs over
 * the pane, or in All chats a page (`menuItems`). On the new chat page, with no chat yet, the list is All chats alone,
 * under its line.
 *
 * On a desktop the items are the sidebar's rows down the rail; on a phone each area is a row of underline tabs, the
 * line between them.
 *
 * For assistive technology each area's items are a tab list named by the area, and the line a separator named by its
 * words. The keyboard moves through every item, across the line, as one list: the arrow keys (up and down on the
 * rail; on a phone left and right, and up and down too), Home and End, wrapping at the ends, and an item is opened as
 * focus reaches it, as one tab list does. Only the open item is a tab stop, so Tab goes on to the pane.
 */
export function ChatSettingsNav({
  areas,
  activeItem,
  wide,
  activeTriggerRef,
}: {
  /** The areas the chat is shown, in the list's order. */
  areas: readonly ChatSettingsArea[];
  /** The open item's key (`ChatSettingsMenuItem.key`). */
  activeItem: string;
  wide: boolean;
  activeTriggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const orientation = wide ? "vertical" : "horizontal";

  // Taken in the capture phase, before each tab list's own arrow keys: the lists are one menu to the keyboard.
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = MOVES[orientation][event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0 || items.length === 0) return;
    const to =
      move === "first"
        ? 0
        : move === "last"
          ? items.length - 1
          : (at + (move === "next" ? 1 : -1) + items.length) % items.length;
    event.preventDefault();
    event.stopPropagation();
    items[to]?.focus();
  };

  return (
    <div data-chat-settings-sections onKeyDownCapture={onKeyDownCapture} className={wide ? RAIL_LIST : PHONE_SECTIONS}>
      {areas.map((area) => (
        <Fragment key={area.id}>
          {area.dividerAbove ? (
            <LabelledDivider
              label={area.label}
              data-chat-settings-area-line={area.id}
              className={wide ? RAIL_AREA_LINE : PHONE_AREA_LINE}
            />
          ) : null}
          <TabsList
            variant={wide ? "rail" : "underline"}
            loop={false}
            // Not a tab stop of its own: the open item is the menu's one stop (see above).
            tabIndex={-1}
            aria-label={area.label}
            data-chat-settings-area-items={area.id}
            className={wide ? undefined : PHONE_STRIP}
          >
            {menuItems(area).map((item) => {
              const isOpen = item.key === activeItem;
              return (
                <TabsTrigger
                  key={item.key}
                  ref={isOpen ? activeTriggerRef : undefined}
                  value={item.key}
                  tabIndex={isOpen ? 0 : -1}
                  variant={wide ? "rail" : "underline"}
                  data-chat-settings-item={item.key}
                  className={wide ? RAIL_ROW : cn(PHONE_STRIP_TAB, "shrink-0")}
                >
                  <span className="truncate">{item.label}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Fragment>
      ))}
    </div>
  );
}

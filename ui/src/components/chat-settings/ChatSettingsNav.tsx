import { Fragment, useId, type KeyboardEvent, type RefObject } from "react";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { pageAddress, pageItemLabel, sectionHasTitle } from "./chat-settings-address";
import type { ChatSettingsArea } from "./contract";
import { LabelledDivider } from "./LabelledDivider";
import {
  PHONE_AREA_LINE,
  PHONE_SECTION_ROW,
  PHONE_SECTION_ROW_TITLED,
  PHONE_SECTION_TITLE,
  PHONE_SECTIONS,
  PHONE_STRIP,
  PHONE_STRIP_TAB,
  RAIL_AREA_LINE,
  RAIL_SECTION_PAGES,
  RAIL_SECTION_TITLE,
} from "./frame-layout";

/** The keys that move between pages, by the menu's direction: the next page, the one before, the first, the last. */
const MOVES: Record<"vertical" | "horizontal", Record<string, "next" | "previous" | "first" | "last">> = {
  vertical: { ArrowDown: "next", ArrowUp: "previous", Home: "first", End: "last" },
  // On a phone the sections are rows, so down and up go on to the next page too, as right and left do.
  horizontal: { ArrowRight: "next", ArrowLeft: "previous", ArrowDown: "next", ArrowUp: "previous", Home: "first", End: "last" },
};

/**
 * The modal's side menu, one list of every page the chat is shown: This chat's sections first, then a labelled line,
 * "All chats", and the pages for every chat under it (Frank, 2026-11-16: "no more 'all chats \ this chat' switch ...
 * a single list with a divider showing the change"). Each section is a title the person cannot click, with its pages
 * under it as the items they choose (Frank, 2026-11-13: "make the side menu not clickable (they're just titles) with
 * sub pages/tabs under them"). Every page is in view: nothing expands or collapses. A section showing one page is one
 * item, named by the section, with no title over it, and an area of one section has its pages directly under its
 * line (`chat-settings-address.ts`). On the new chat page, with no chat yet, the list is All chats alone, under its
 * line.
 *
 * On a desktop the sections run down the rail, the titles in the sidebar chat list's heading type over the sidebar's
 * rows, a titled section's rows set 12px in under its title as its sub-list (`RAIL_SECTION_PAGES`); on a phone each
 * section is a row of underline tabs with its title as the row's label at the left, and All chats' line stands
 * between the rows over a row of its own.
 *
 * For assistive technology a title is a heading (h3, under the dialog's title), the line a separator named by its
 * words, and each section's pages a tab list named by it, so the pages are the only things chosen. The keyboard moves
 * through the pages of every section, across the line, as one list: the arrow keys (up and down on the rail; on a
 * phone left and right, and up and down too, since its sections are rows one under another), Home and End, wrapping
 * at the ends, and a page is opened as focus reaches it, as one tab list does. Only the open page is a tab stop, so
 * Tab goes on to the close and the page rather than into the next section (and opening it).
 */
export function ChatSettingsNav({
  areas,
  activeAddress,
  wide,
  activeTriggerRef,
}: {
  /** The areas the chat is shown, in the list's order: their sections are what the menu lists. */
  areas: readonly ChatSettingsArea[];
  activeAddress: string;
  wide: boolean;
  activeTriggerRef: RefObject<HTMLButtonElement | null>;
}) {
  const baseId = useId();
  const orientation = wide ? "vertical" : "horizontal";

  // Taken in the capture phase, before each tab list's own arrow keys: the lists are one menu to the keyboard.
  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    const move = MOVES[orientation][event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const pages = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'));
    const at = pages.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0 || pages.length === 0) return;
    const to =
      move === "first"
        ? 0
        : move === "last"
          ? pages.length - 1
          : (at + (move === "next" ? 1 : -1) + pages.length) % pages.length;
    event.preventDefault();
    event.stopPropagation();
    pages[to]?.focus();
  };

  return (
    <div
      data-chat-settings-sections
      onKeyDownCapture={onKeyDownCapture}
      className={wide ? "flex flex-col gap-3" : PHONE_SECTIONS}
    >
      {areas.map((area) => {
        const sections = area.sections;
        // On a phone, the rows of an area with a titled section keep a label column, so their tabs start at one edge.
        const anyTitled = sections.some((section) => sectionHasTitle(area, section));
        return (
          <Fragment key={area.id}>
            {area.dividerAbove ? (
              <LabelledDivider
                label={area.label}
                data-chat-settings-area-line={area.id}
                className={wide ? RAIL_AREA_LINE : PHONE_AREA_LINE}
              />
            ) : null}
            {sections.map((section, index) => {
              const titled = sectionHasTitle(area, section);
              const afterTitled = index > 0 && sectionHasTitle(area, sections[index - 1]);
              const titleId = `${baseId}-${section.id}`;
              return (
                <div
                  key={section.id}
                  data-chat-settings-section={section.id}
                  className={cn(
                    wide ? "flex flex-col" : anyTitled ? PHONE_SECTION_ROW_TITLED : PHONE_SECTION_ROW,
                    // On the rail, a lone page after a titled section stands apart from it, as a title would set it.
                    wide && afterTitled && !titled && "mt-4",
                  )}
                >
                  {titled ? (
                    <h3 id={titleId} data-chat-settings-section-title className={wide ? RAIL_SECTION_TITLE : PHONE_SECTION_TITLE}>
                      {section.label}
                    </h3>
                  ) : !wide && anyTitled ? (
                    // The label column stays, so every row's tabs start at one edge.
                    <span aria-hidden="true" />
                  ) : null}
                  <TabsList
                    variant={wide ? "rail" : "underline"}
                    loop={false}
                    // Not a tab stop of its own: the open page is the menu's one stop (see above).
                    tabIndex={-1}
                    aria-labelledby={titled ? titleId : undefined}
                    aria-label={titled ? undefined : section.label}
                    // On the rail a titled section's pages sit in under its title, its sub-list; on a phone the title is
                    // already the row's label at the left, with the pages beside it.
                    className={wide ? (titled ? RAIL_SECTION_PAGES : undefined) : PHONE_STRIP}
                  >
                    {section.pages.map((page) => {
                      const address = pageAddress(section, page);
                      const isOpen = address === activeAddress;
                      return (
                        <TabsTrigger
                          key={page.id}
                          ref={isOpen ? activeTriggerRef : undefined}
                          value={address}
                          tabIndex={isOpen ? 0 : -1}
                          variant={wide ? "rail" : "underline"}
                          data-chat-settings-page={address}
                          className={cn(!wide && PHONE_STRIP_TAB)}
                        >
                          <span className="truncate">{pageItemLabel(section, page)}</span>
                        </TabsTrigger>
                      );
                    })}
                  </TabsList>
                </div>
              );
            })}
          </Fragment>
        );
      })}
    </div>
  );
}

import type { ChatSettingsArea, ChatSettingsChat, ChatSettingsPage, ChatSettingsSection } from "./contract";

/**
 * Where a page of the chat settings modal lives in the chat's address, and which pages a chat is shown. Pure, so the
 * route hook, the frame and the tests read one set of rules.
 *
 * The address is `?settings=<section>/<page>`, or `?settings=<section>` for the section's first page; section ids are
 * unique across the areas, so the address never names the area (`?settings=all/display`, `?settings=compaction`).
 * Opening on a page the address does not name exactly takes the nearest one that applies: a page the section does
 * not hold (or that does not apply to this chat) opens the section's first page; a section no area holds, or an empty
 * value, opens the first page of the area the modal opens on (This chat). A section's former ids still open it.
 */

/** The address of one page: `<section>/<page>`. Also the value the frame's tabs use for it. */
export function pageAddress(section: ChatSettingsSection, page: ChatSettingsPage): string {
  return `${section.id}/${page.id}`;
}

/**
 * The areas a chat is shown, each with only the sections that have a page that applies to it, and those with only
 * such pages. A section left with none is left out, and so is an area. With no chat yet (the new chat page, no
 * session key) an area that needs one (This chat) is left out whole.
 */
export function applicableAreas(areas: readonly ChatSettingsArea[], chat: ChatSettingsChat): ChatSettingsArea[] {
  return areas.flatMap((area) => {
    if (area.needsChat && !chat.sessionKey) return [];
    const sections = area.sections.flatMap((section) => {
      const pages = section.pages.filter((page) => page.appliesTo(chat));
      return pages.length > 0 ? [{ ...section, pages }] : [];
    });
    return sections.length > 0 ? [{ ...area, sections }] : [];
  });
}

export type ResolvedPage = {
  area: ChatSettingsArea;
  section: ChatSettingsSection;
  page: ChatSettingsPage;
  address: string;
};

/** The first page of an area, as its address; what choosing the area opens. */
export function firstPageOf(area: ChatSettingsArea): string | null {
  const section = area.sections[0];
  const page = section?.pages[0];
  return section && page ? pageAddress(section, page) : null;
}

/**
 * The page an address opens, among the areas a chat is shown (`applicableAreas`); `opensOn` is the area an address
 * that names no section opens (the first area when the chat is not shown it). Null only when no area is shown.
 */
export function resolvePage(
  areas: readonly ChatSettingsArea[],
  requested: string | null,
  opensOn: string,
): ResolvedPage | null {
  const [sectionId = "", pageId = ""] = (requested ?? "").split("/");
  for (const area of areas) {
    const section =
      area.sections.find((entry) => entry.id === sectionId) ??
      area.sections.find((entry) => entry.formerIds?.includes(sectionId));
    if (!section) continue;
    const page = section.pages.find((entry) => entry.id === pageId) ?? section.pages[0];
    if (page) return { area, section, page, address: pageAddress(section, page) };
  }
  const area = areas.find((entry) => entry.id === opensOn) ?? areas[0];
  const section = area?.sections[0];
  const page = section?.pages[0];
  return area && section && page ? { area, section, page, address: pageAddress(section, page) } : null;
}

/**
 * Whether the menu draws a section's title over its pages: only when its area holds more than one section (an area
 * of one, All chats, has its pages directly under the area) and the section shows two pages or more (a section of
 * one page is one item, named by the section).
 */
export function sectionHasTitle(area: ChatSettingsArea, section: ChatSettingsSection): boolean {
  return area.sections.length > 1 && section.pages.length > 1;
}

/** The words for a page in the menu: its own label in a section of pages, the section's label when it stands alone. */
export function pageItemLabel(section: ChatSettingsSection, page: ChatSettingsPage): string {
  return section.pages.length > 1 ? page.label : section.label;
}

/**
 * The open page's place in words, for the pane's title: the section, then the page; the section alone when it shows
 * one page; the page alone in an area of one section named as the area (All chats), whose name the choice of area
 * over the menu already says.
 */
export function pagePlace(area: ChatSettingsArea, section: ChatSettingsSection, page: ChatSettingsPage): string[] {
  if (section.pages.length <= 1) return [section.label];
  return area.sections.length === 1 && section.label === area.label ? [page.label] : [section.label, page.label];
}

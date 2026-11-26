import type { ChatSettingsArea, ChatSettingsChat, ChatSettingsPage, ChatSettingsSection } from "./contract";

/**
 * Where a page of the chat settings modal lives in the chat's address, and which pages a chat is shown. Pure, so the
 * route hook, the frame and the tests read one set of rules.
 *
 * The address is `?settings=<section>/<page>`, or `?settings=<section>` for the section's first page; section ids are
 * unique across the areas, so the address never names the area (`?settings=all/display`, `?settings=compaction`).
 * `?settings=<section>/<page>/<item>` also names one setting on the page (`?settings=compaction/settings/idle`): the page
 * opens, brings the setting marked `data-settings-item="<item>"` into view and marks it for a moment (A-1126-39: any
 * notice, card or reply can link straight to the setting it is about).
 * Opening on a page the address does not name exactly takes the nearest one that applies: a page the section does
 * not hold (or that does not apply to this chat) opens the section's first page; a section no area holds, or an empty
 * value, opens the first page of the area the modal opens on (This chat). A section's former ids still open it.
 */

/** The address of one page: `<section>/<page>`. Also the value the frame's tabs use for it. */
export function pageAddress(section: ChatSettingsSection, page: ChatSettingsPage): string {
  return `${section.id}/${page.id}`;
}

/** An item's id: plain letters, digits and dashes, as a page marks its settings. */
const ITEM_ID = /^[a-z0-9][a-z0-9-]*$/i;

/** The setting an address names after its page (`compaction/settings/idle` names `idle`), or null when it names none. */
export function requestedItem(requested: string | null): string | null {
  const item = (requested ?? "").split("/")[2] ?? "";
  return ITEM_ID.test(item) ? item : null;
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
  // A page that has since become a section of its own ("all/voice") opens that section's first page.
  for (const area of areas) {
    const section = area.sections.find((entry) => requested && entry.formerPages?.includes(requested));
    const page = section?.pages[0];
    if (section && page) return { area, section, page, address: pageAddress(section, page) };
  }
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
 * One item of the side menu (Frank, 2026-11-16: "move settings / history pinned/add into tabs on the right for those
 * pages", and a flat menu with no sub-lists or group headers): each section is one item, and its pages are tabs over
 * the pane (This chat); in an area whose pages are its items (`pagesInMenu`, All chats), each page is one item, and a
 * `tabbed` section one item with its pages as tabs (All chats › Voice). `key`
 * is the item's value in the menu (a section id, or a page's address, which a section id never equals); `pages` the
 * pages it opens, its first when chosen; `place` the pane's title for it.
 */
export type ChatSettingsMenuItem = {
  key: string;
  label: string;
  section: ChatSettingsSection;
  pages: readonly ChatSettingsPage[];
  place: string[];
};

/** The items an area lists in the side menu, in order (see `ChatSettingsMenuItem`). */
export function menuItems(area: ChatSettingsArea): ChatSettingsMenuItem[] {
  if (area.pagesInMenu) {
    return area.sections.flatMap((section) => section.tabbed ? [{
      key: section.id,
      label: section.label,
      section,
      pages: section.pages,
      // "All chats › Voice", its pages the tabs under the title.
      place: [area.label, section.label],
    }] : section.pages.map((page) => ({
      key: pageAddress(section, page),
      label: page.label,
      section,
      pages: [page],
      // "All chats › Display": the area's name stays in the title, so its Messages reads apart from This chat's.
      place: [section.label, page.label],
    })));
  }
  return area.sections.map((section) => ({
    key: section.id,
    label: section.label,
    section,
    pages: section.pages,
    // "Compaction": the tab under the title names the page, so the title does not say it twice.
    place: [section.label],
  }));
}

/** The menu item that holds a page: what the menu shows as open while the page is on screen. */
export function menuItemOf(area: ChatSettingsArea, section: ChatSettingsSection, page: ChatSettingsPage): ChatSettingsMenuItem | null {
  return menuItems(area).find((item) => item.section.id === section.id && item.pages.includes(page)) ?? null;
}

/** The address a menu item opens: its first page's. Null for a key no shown area lists. */
export function menuItemAddress(areas: readonly ChatSettingsArea[], key: string): string | null {
  for (const area of areas) {
    const item = menuItems(area).find((entry) => entry.key === key);
    const page = item?.pages[0];
    if (item && page) return pageAddress(item.section, page);
  }
  return null;
}

/**
 * The open page's place in words for the site assistant, the area first: "This chat › Compaction › History", "This
 * chat › Messages", "All chats › Display".
 */
export function assistPlace(area: ChatSettingsArea, section: ChatSettingsSection, page: ChatSettingsPage): string[] {
  return [
    area.label,
    ...(section.label === area.label ? [] : [section.label]),
    ...(section.pages.length > 1 ? [page.label] : []),
  ];
}

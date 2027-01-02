import type { ComponentType } from "react";

/**
 * What the chat settings frame gives a page, and the only thing it gives: the
 * chat's session key, whether the person can write in it, and the agent when no
 * chat names it yet. A page loads and saves its own data, and pages share no
 * state, so none can break another
 * (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md).
 */
export type ChatSettingsPageProps = {
  /**
   * The chat's session key; null on the new chat page, before the chat exists, which is shown only the areas that
   * need no chat (All chats; see `ChatSettingsArea.needsChat`).
   */
  sessionKey: string | null;
  /** The chat is a transcript the person cannot write in: a page shows its data and changes none of it. */
  readOnly: boolean;
  /** The agent, where no session key names it: on the new chat page, the agent the next chat starts with. */
  agentId?: string;
};

/**
 * What `appliesTo` is asked about: the facts a page is given, and whether the chat runs on a coding harness, as the
 * runtime says (`lib/harness-chat.ts`), for the pages a harness has no use for. `choosesPool` is set for a chat on a
 * harness that keeps the choice of its account pool all the same (`components/pools/harness-chat-pool.ts`).
 */
export type ChatSettingsChat = ChatSettingsPageProps & {
  harnessChat?: boolean;
  choosesPool?: boolean;
  /** False on a runtime that does not advertise chat letters and colours (`chat.avatar.initials`). */
  chatInitialsSupported?: boolean;
};

/** One page of the modal: what the pane shows when its tab, or its item in the side menu, is chosen. */
export type ChatSettingsPage = {
  /**
   * The page's place in its section's address (`?settings=<section>/<page>`): lower-case words joined by hyphens,
   * never changed once a link may exist, and unique in its section.
   */
  id: string;
  /**
   * The page's tab over the pane, a short word under its section's title ("Settings", "History"); in an area of one
   * section (All chats), its item in the side menu ("Display").
   */
  label: string;
  /**
   * What the page shows. A lazy component (`lazyWithRetry`, never plain `React.lazy`) keeps its code out of the chat
   * page until the page opens; the frame waits for it. The frame titles the pane and draws the section's tabs, so a
   * page starts with its own content and does not repeat its name as its first heading; its groups are `h3`s
   * (`SubsectionHeader`), under the dialog's title.
   */
  component: ComponentType<ChatSettingsPageProps>;
  /** Whether the page has anything to show for this chat; a page that does not apply is left out of the menu. */
  appliesTo: (chat: ChatSettingsChat) => boolean;
};

/**
 * One section of the modal: one item in its side menu, named by its label, whose pages are tabs in the pane's header
 * under the section's title ("Compaction", then "Settings | History"; Frank, 2026-11-16: "move settings / history
 * pinned/add into tabs on the right for those pages"). In an area with `pagesInMenu` (All chats), the section's pages
 * are the menu's items instead (`menuItems`). Adding a page is adding one entry to a section's `pages`, and adding a
 * section one entry to its area's `sections` in `tabs.ts`; the frame is not edited.
 *
 * A section whose pages all do not apply is left out. A section showing one page has no tabs (so a read-only chat's
 * Pinned items, which has only its list, is that list under "Pinned items"). Section ids are unique across the areas.
 */
export type ChatSettingsSection = {
  /** The section's place in the address (`?settings=<section>` opens its first page). Rules as for a page's id. */
  id: string;
  /** The section's item and title, a short noun that never uses the bare word "Pin" (which pins a chat to the sidebar). */
  label: string;
  /** What its settings apply to, in place of the area's line, when they don't all reach as far as the area's do. */
  description?: string;
  /** Its pages, in the order its tabs list them; the first that applies is the one the section opens on. */
  pages: readonly ChatSettingsPage[];
  /** Ids the section was addressed by before, so a link already sent still opens it (`?settings=pinned-items`). */
  formerIds?: readonly string[];
  /**
   * Whole addresses (`<section>/<page>`) a page of another section had before it became this section, which open this
   * section's first page, so a link already sent still opens it (`?settings=all/voice`, All chats › Voice before its tabs).
   */
  formerPages?: readonly string[];
  /**
   * In an area whose pages are the menu's items (`pagesInMenu`, All chats), this section is one item instead, titled
   * "<area> › <section>" ("All chats › Voice"), with its pages as tabs over the pane, as a section is elsewhere (Frank,
   * 2026-11-16: "the voice modal is very messy, it needs tabs").
   */
  tabbed?: boolean;
};

/**
 * One of the modal's two groups of pages, listed one after the other in its side menu: This chat, the settings for the
 * chat it was opened from, then a labelled line and All chats, the settings for every chat (Frank, 2026-11-13: "two
 * sections, all chats, this chat"; 2026-11-16: "no more 'all chats \ this chat' switch ... a single list with a divider
 * showing the change"). An area holds sections, each one item in the menu, or with `pagesInMenu` each page one.
 */
export type ChatSettingsArea = {
  /** The area's own id (never in the address, which names a section). */
  id: string;
  /** Its name: the words on its line in the menu (`dividerAbove`), and the site assistant's first word for its pages. */
  label: string;
  /** The line under the pane's title while one of its pages is open: what that page's settings apply to. */
  description: string;
  /**
   * Its pages stand under a labelled line, its label between two hairlines, which marks where the list goes from the
   * chat's own settings to wider ones (All chats). This chat, which heads the list, has none.
   */
  dividerAbove?: boolean;
  /**
   * Its pages are the menu's items, each titled "<section> › <page>" ("All chats › Display"), rather than each section
   * being one item with its pages as tabs over the pane: All chats, one section whose pages are each a page of their own.
   */
  pagesInMenu?: boolean;
  /**
   * Its settings belong to the chat the modal was opened from (This chat), so the new chat page, which has no chat
   * yet, is not shown the area at all and opens on the others (Frank, 2026-11-15: a settings cog on the new chat page).
   */
  needsChat?: boolean;
  sections: readonly ChatSettingsSection[];
};

import type { ComponentType } from "react";

/**
 * What the chat settings frame gives a tab, and the only thing it gives: the
 * chat's session key and whether the person can write in it. A tab loads and
 * saves its own data, and tabs share no state, so neither can break another
 * (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md).
 */
export type ChatSettingsTabProps = {
  sessionKey: string;
  /** The chat is a transcript the person cannot write in: a tab shows its data and changes none of it. */
  readOnly: boolean;
};

/** What `appliesTo` is asked about: the same two facts a tab is given. */
export type ChatSettingsChat = ChatSettingsTabProps;

/**
 * One tab of the chat settings modal. Adding a tab is adding one entry to the
 * list in `tabs.ts`; the frame is not edited.
 */
export type ChatSettingsTab = {
  /**
   * The tab's place in the address (`?settings=<id>`): lower-case words joined
   * by hyphens, never changed once a link may exist, and unique in the list.
   */
  id: string;
  /** The tab's name, a short noun that never uses the bare word "Pin" (which means pinning a chat to the sidebar). */
  label: string;
  /**
   * What the tab shows. A lazy component (`lazyWithRetry`, never plain `React.lazy`) keeps its code out of the chat
   * page until the tab opens; the frame waits for it. The frame draws the title over it (the label), so the tab starts
   * with its own content and does not repeat the label as its first heading; its sections are `h3`s
   * (`SubsectionHeader`), under the dialog's title.
   */
  component: ComponentType<ChatSettingsTabProps>;
  /** Whether the tab has anything to show for this chat; a tab that does not apply is left out of the strip. */
  appliesTo: (chat: ChatSettingsChat) => boolean;
};

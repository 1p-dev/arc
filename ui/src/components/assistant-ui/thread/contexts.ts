// React contexts for values that message components need -- avoids passing
// through Thread's `components` prop which would create new inline arrow
// functions on every render, causing assistant-ui to unmount/remount all
// messages.

import { createContext } from "react";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import { EMPTY_TELEPHONY_CALL_INDEX, type TelephonyCallIndex } from "@/lib/telephony-calls";
import type { PreviewUrlOpenTarget, WorkspaceOpenTarget } from "./markdown";


/** Discriminators (matched against a system notice's `type` and its
 *  `data.source`) that the current surface hides from its own stream.
 *  `SystemMessage` consults this and renders nothing for a match. Empty by
 *  default, so every surface shows all notices unless it opts in -- the
 *  site-assist panel passes `["surface"]` to drop the attach/detach notices
 *  for the very panel they describe. */
export const HiddenSystemNoticesContext = createContext<readonly string[]>([]);

/**
 * The chat a card of this thread may act in: its session key, or null where a card only tells. A read-only chat takes no
 * message, a damaged one shows no model picker, and an Inbox entry has none and answers in a session of its own. Null
 * outside a thread.
 */
export const CardActionSessionContext = createContext<string | null>(null);

/** The entry of the no-answer card whose message still waits (`waiting-card.ts`), or null when the chat went on. */
export const WaitingCardContext = createContext<string | null>(null);

/** What the thread gives {@link CardActionSessionContext}. */
export function cardActionSession(chat: {
  sessionKey: string | null | undefined;
  readOnly: boolean;
  hideModelControls: boolean;
  damaged: boolean;
}): string | null {
  return chat.readOnly || chat.hideModelControls || chat.damaged ? null : chat.sessionKey || null;
}

/**
 * The composer as an Inbox entry's reply box (Thread's `entrySheet`): a plain hairline-bordered field in the entry's
 * own reading column instead of the chat's raised pill. "left" aligns it with the left-aligned entry on the desktop
 * Inbox page; "center" centres it in the modal (and standalone views). Null (the default) is every chat's own
 * composer, unchanged.
 */
export type ComposerSheet = "left" | "center" | null;
export const ComposerSheetContext = createContext<ComposerSheet>(null);

/**
 * How the pictures (ZoomablePicture) in one part of the page are drawn, where that part sets it (the Inbox: an entry's
 * body, its conversation). `capClass` caps the picture's drawn size, keeping its shape; the viewer still opens it at its
 * own size (D-15d4d470b03e). `opensInModal` lets a picture inside a modal dialog open the viewer all the same, in the
 * dialog's own layer (the Inbox's panel and phone sheet, where a capped picture would otherwise be stuck small).
 * Absent, as in every chat, a picture is drawn as it always was, and stays plain in a modal.
 */
export type PictureFrame = { capClass: string; opensInModal: boolean };
export const PictureFrameContext = createContext<PictureFrame | null>(null);

/** The column an entry's reply box stands in: centred in the modal (`min(720, pane - 32)`), or left-aligned 40px from the list on the desktop page. */
export const ENTRY_SHEET_COLUMN_CLASS = "px-4 w-full max-w-[752px] mx-auto";
export const ENTRY_SHEET_PAGE_COLUMN_CLASS = "pl-10 pr-6 w-full max-w-[784px]";

/** True when the thread renders in a squeezed column (the side-chat next to a
 *  wide preview pane). Message components consume this to drop layout that
 *  assumes a wide centred column with side gutters -- notably the user-avatar
 *  outdent (`sm:-mr-11`), which otherwise pushes the avatar past the panel edge
 *  where the panel's `overflow-hidden` clips it. Default false leaves every
 *  other form of the chat (full-screen desktop, mobile) untouched. */
export const CompactLayoutContext = createContext(false);

/**
 * The reading column is 720 px wide at most and each outboard avatar sits
 * 44 px outside it (`-ml-11` / `-mr-11`), so the thread's viewport needs
 * 720 + 2 x 44 = 808 px of client width before both avatars fit inside it;
 * narrower, the operator avatar on the right runs past the viewport's edge and
 * the thread grows a horizontal scrollbar (seen with the sidebar open on a
 * laptop, 2026-09-06). A few px of margin covers the avatar's pop-in scale.
 */
export const OUTBOARD_AVATAR_MIN_VIEWPORT_PX = 816;

/** Whether a thread viewport of this client width has room for the outboard avatars. */
export function hasOutboardAvatarRoom(viewportClientWidth: number): boolean {
  return viewportClientWidth >= OUTBOARD_AVATAR_MIN_VIEWPORT_PX;
}

/** True while the thread's viewport has room for avatars outside the reading
 *  column. Thread measures its viewport and publishes this; below the room
 *  the message cards use their in-row header (avatar beside the name, the
 *  phone layout) at every window size instead. Default true keeps standalone
 *  renders and tests on the wide layout. */
export const OutboardAvatarsContext = createContext(true);

/** Where the mobile new-chat landing wants the composer's big quick-action row
 *  (Photo / Voice message / Call): under the greeting, in the upper third of
 *  the page, rather than hugging the composer at the bottom of the screen.
 *
 *  The three buttons are triggers for state the composer owns -- its file
 *  inputs, its recorder -- so the row stays in the composer's React tree and
 *  is portalled into this node. Thread renders the node inside the empty-state
 *  block right below the greeting; null (desktop, an open chat, any surface
 *  that does not render one) leaves the row where it has always been. */
export const HomeQuickActionsSlotContext = createContext<HTMLElement | null>(null);

/** The layer over the empty space above the centred new-chat greeting, where
 *  the page's notices portal (thread/home-notices-slot.tsx). Null when the page
 *  is not centred or that space is too short, and the notices stay inline. */
export const HomeNoticesSlotContext = createContext<HTMLElement | null>(null);

/** The id of the reply the thread is currently producing (the latest
 *  assistant message not superseded by a newer human turn), or null. The
 *  progress line keys its "running" on this rather than on being the last
 *  message, because a run carries on across the runtime's own injected rows
 *  (a tools-loaded continuation) that sit after the reply for a moment. */
export const CurrentReplyContext = createContext<string | null>(null);

/**
 * Scroll coordination owned by `Thread`: lets a panel inside a message jump
 * to its top or enclosing reply without fighting bottom-follow, row-glide or
 * the reader anchor during a still-running reply. Null outside a `Thread`.
 */
export interface ThreadScrollController {
  scrollToElement(target: HTMLElement, options?: { topGapPx?: number }): void;
  isFollowing(): boolean;
  getViewport(): HTMLElement | null;
  offsetOf(el: Element): number;
}

export const ThreadScrollControllerContext = createContext<ThreadScrollController | null>(null);

/** The latest todo tool call of each list in the loaded transcript. Older todo
 *  calls remain in history but suppress their visual cards. null keeps
 *  standalone message renderers backwards-compatible. */
export const LatestTodoCallsContext = createContext<ReadonlySet<string> | null>(null);

/** A periodically-updated "now" so relative message timestamps re-render as
 *  time passes. Provided once (see `NowProvider`) and consumed only by the
 *  timestamp leaf (`MessageTime`), so the tick re-renders the labels and not
 *  whole message components. */
export const NowContext = createContext<Date>(new Date());

/** Timestamp of the enclosing system-event row (`UserMessage.tsx`), so its
 *  notice card draws the time on its own line rather than in a footer below.
 *  Undefined everywhere else, so typed system notices that carry no time stay
 *  as they are. */
export const NoticeTimeContext = createContext<Date | undefined>(undefined);

/** The telephone calls in the loaded transcript, derived once by
 *  AgentRuntimeProvider (see lib/telephony-calls.ts) and read by the call
 *  cards, the caller bubble and the spoken/chat-only marks. `sessionKey` is
 *  the chat the hang-up button ends. The default is an empty index with no
 *  session, so a card rendered outside a chat makes no live-call claim. */
export type TelephonyCallsContextValue = {
  sessionKey: string;
  index: TelephonyCallIndex;
};

export const TelephonyCallsContext = createContext<TelephonyCallsContextValue>({
  sessionKey: "",
  index: EMPTY_TELEPHONY_CALL_INDEX,
});

export interface MessageCallbacks {
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Open an external URL in the wide/standard preview pane (the
   *  `preview-url://` markdown link convention). Distinct from workspace://
   *  which opens local workspace files. */
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
  /** Show a picture the chat already has a URL for -- an inline image in a
   *  message, a generated image, an attachment with no workspace reference --
   *  in a viewer of the surface's choosing. Set only by the Sidekick side
   *  panel, which shows it in its own overlay (SIDEBAR.md, "Previews"); left
   *  undefined everywhere else, where such an image stays an inert `<img>`. */
  onImagePreviewOpen?: (target: { url: string; fileName?: string }) => void;
  /** Fork the chat keeping all messages up to (and including) the given transcript seqs. */
  onForkAtMessage?: (transcriptSeqs: number[]) => void;
  /** Delete the message(s) identified by their transcript seq number(s). */
  onDeleteMessage?: (transcriptSeqs: number[]) => void;
  /** Rewind: remove all messages after the highest seq in the given array.
   *  Only offered on non-user messages -- user-role leaves trip pi-coding-agent
   *  heuristics on the next reply. Use Edit/Try-Again for user messages. */
  onRewindToMessage?: (transcriptSeqs: number[]) => void;
  /** Replay: rewind to before this message and resend it. */
  onReplayMessage?: (transcriptSeqs: number[], messageText: string) => void;
}

export const MessageCallbacksContext = createContext<MessageCallbacks>({});

type TranscriptActions = Pick<
  MessageCallbacks,
  "onForkAtMessage" | "onDeleteMessage" | "onRewindToMessage" | "onReplayMessage"
>;

/**
 * Which of the four transcript actions a chat offers. A message hides an action
 * whose callback is absent, so this is the one place they are withheld.
 *
 * A read-only transcript offers none. So does a chat with a coding harness
 * (operator, 2026-11-23): the harness keeps its own context, so all four would
 * change only what Arc shows, and the runtime refuses fork, rewind and delete
 * there too (`harness-chat-mutation-refusal.ts`). Try again and edit-and-resend
 * go with them, because they rewind first. The chat is a harness chat by its
 * key, the same signal the runtime reads (`isAcpHarnessSession`).
 *
 * A chat with an agent on another installation keeps fork and delete, which are
 * honest local operations, and loses rewind, try again and edit-and-resend:
 * they are not broken, they are untrue. They change only this side while the
 * other installation keeps its memory, and the resend crosses as the same words
 * again in a new turn.
 */
export function offeredTranscriptActions(
  actions: TranscriptActions,
  chat: { readOnly: boolean; remoteAgent: boolean; sessionKey: string | null | undefined },
): TranscriptActions {
  if (chat.readOnly || isAcpHarnessSession(chat.sessionKey)) return {};
  if (!chat.remoteAgent) return actions;
  return { onForkAtMessage: actions.onForkAtMessage, onDeleteMessage: actions.onDeleteMessage };
}

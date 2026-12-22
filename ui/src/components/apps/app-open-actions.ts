import type { StartChatOptions } from "@/hooks/useStartChat";
import { offerChatDraft } from "@/lib/chat-draft-handoff";
import { openInbox } from "@/lib/inbox/inbox-open";
import { parseWorkspaceHref, type WorkspaceOpenTarget } from "@/lib/workspace-link";
import { workspaceLinkRoute } from "@/lib/workspace-link-kind";
import { APP_PORT_KINDS } from "./app-frame-protocol";
import { appOpenPath, readAppOpen, type AppOpenAsk } from "./app-open";

/**
 * What the page does with an ask it has allowed (`app-open.ts`), by where the app is shown.
 *
 * - On a page or in a panel tab, Arc goes there in this window: a chat opens in the main pane and the tab stays open.
 *   A chat's `draft` joins the chat's composer draft first (`chat-draft-handoff.ts`), for the person to send.
 * - In a window of its own, the ask goes to the Arc window that opened it, which takes it as its own (focused, and
 *   checked again by shape), or, when there is none (a bookmark, or that window closed), to a new tab of Arc.
 * - The Inbox, on a page or in a panel tab, opens as the panel over this window (`openInbox`), on the entry asked or its
 *   list; on a phone (`place.phone`, the caller's `useIsMobile`) it goes to the Inbox page instead. From a window of its own it goes, like a chat, to the Arc window that opened it, or to `/inbox` in a new tab.
 * - A link, in every place, opens its outside page in a new tab from the window the app is in (`openLink`), which has
 *   the person's hand on it. It never moves a window of Arc and is never handed to another.
 *
 * What a window can do without the person's hand is what the opener has already settled (`createAppOpener`): an ask
 * reaches here only while the page has user activation, asked again when its check answers, so `window.open` below
 * runs only inside the activation that lets it, never after a slow check has let it lapse. `opener.focus()` is a
 * request the browser may ignore for another window; the main window takes the ask by its message either way.
 */

/** The message an app's window posts to the Arc window that opened it. Same origin only, both ways. */
export const APP_WINDOW_OPEN_MESSAGE = "player-one-app-window:open";

/**
 * An outside page an app asked for (`link`, held to `https:` by `readAppOpen`), in a new tab with no way back:
 * `noopener` leaves it no `window.opener` to reach or move Arc's window by, and `noreferrer` tells it nothing of where
 * it came from. This window stays where it is, and the app is told nothing.
 */
export function openLink(url: string, win: Window = window): void {
  win.open(url, "_blank", "noopener,noreferrer");
}

/**
 * A workspace file or folder an app asked for (`workspace`, verified by `pageOpenCheck` via `workspace.get`).
 * Beside a chat (`onWorkspaceOpen` provided), it opens in a panel tab; on a standalone page or window, it opens
 * `/workspaces/<id>?file=<path>` in a new tab with no opener so the app stays open where it is.
 */
export function openWorkspace(
  href: string,
  win: Window = window,
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void,
): void {
  const target = parseWorkspaceHref(href);
  if (!target.workspaceId) return;
  if (onWorkspaceOpen) {
    onWorkspaceOpen(target);
    return;
  }
  openLink(workspaceLinkRoute(target), win);
}

export type AppOpenPlace = {
  phone?: boolean;
  /** Current project scope passed through to `startChat` when starting a `new-chat`. */
  projectId?: string;
  /**
   * Agent id already verified against `agents.list` for this `new-chat` ask (e.g. by `pageOpenCheck` in
   * `useAppSession`). Used only when `ask.ref === ""` or `verifiedAgentId === ask.ref`.
   */
  verifiedAgentId?: string;
  /**
   * Checks a `new-chat` ask's `ref` (`""` for the install's default agent, or a named agent id) against
   * `agents.list`, returning the validated agent id or `null` (fail closed) if unlisted or hidden.
   */
  resolveAgentId?: (ref: string) => Promise<string | null>;
  /** Opens a fresh chat with a starting prompt and optional pinned skills (`useStartChat`). */
  startChat?: (options: StartChatOptions) => Promise<void>;
};

export function openInThisWindow(
  ask: AppOpenAsk,
  navigate: (path: string) => void,
  win: Window = window,
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void,
  place: AppOpenPlace = {},
): void {
  if (ask.kind === "link") return openLink(ask.ref, win);
  if (ask.kind === "workspace") return openWorkspace(ask.ref, win, onWorkspaceOpen);
  if (ask.kind === "inbox" && place.phone) return navigate(appOpenPath({ kind: "inbox", ref: ask.ref }));
  if (ask.kind === "inbox") return openInbox(ask.ref || null);
  if (ask.kind === "new-chat") {
    const runWithAgent = (agentId: string | null | undefined) => {
      if (!agentId) return;
      if (ask.prompt !== undefined) {
        if (!place.startChat) return;
        void place.startChat({
          prompt: ask.prompt,
          agentId,
          projectId: place.projectId,
          skills: ask.skills,
        }).catch(() => undefined);
        return;
      }
      navigate(appOpenPath({ kind: "new-chat", ref: agentId }));
    };
    const preverified =
      place.verifiedAgentId && (ask.ref === "" || place.verifiedAgentId === ask.ref)
        ? place.verifiedAgentId
        : null;
    if (preverified) {
      runWithAgent(preverified);
    } else if (place.resolveAgentId) {
      void place.resolveAgentId(ask.ref).then(runWithAgent, () => undefined);
    }
    return;
  }
  if (ask.draft !== undefined) offerChatDraft(ask.ref, ask.draft);
  navigate(appOpenPath({ kind: ask.kind, ref: ask.ref }));
}

/** Hands the ask to the Arc window that opened this one, or opens Arc in a new tab at it. */
export function openFromAppWindow(ask: AppOpenAsk, win: Window = window): void {
  // From here, where the person's hand is: the Arc window that opened this one has no activation to open a tab with.
  if (ask.kind === "link") return openLink(ask.ref, win);
  if (ask.kind === "workspace") return openWorkspace(ask.ref, win);
  let opener: Window | null = null;
  try {
    opener = win.opener && !win.opener.closed && win.opener.location.origin === win.location.origin ? (win.opener as Window) : null;
  } catch {
    // Another origin's window: never posted to.
    opener = null;
  }
  if (opener) {
    opener.postMessage({ type: APP_WINDOW_OPEN_MESSAGE, ask }, win.location.origin);
    opener.focus();
    return;
  }
  if (ask.draft !== undefined) offerChatDraft(ask.ref, ask.draft, win);
  win.open(appOpenPath({ kind: ask.kind, ref: ask.ref }), "_blank");
}

/**
 * The ask an app window posted, as the main window reads it: from this same origin and from a window, and of exactly
 * the shape the port carries (`readAppOpen`), so nothing else on the origin can steer the person somewhere else. Never
 * a link or workspace: an app's window opens those itself (`openFromAppWindow`), and the main window has no hand on it to check.
 */
export function readAppWindowOpen(event: MessageEvent, origin: string): AppOpenAsk | null {
  if (event.origin !== origin || !event.source) return null;
  const data = event.data as { type?: unknown; ask?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== APP_WINDOW_OPEN_MESSAGE || Object.keys(data).length !== 2) return null;
  const ask = data.ask as Record<string, unknown> | null;
  if (!ask || typeof ask !== "object") return null;
  const read = readAppOpen({ t: APP_PORT_KINDS.open, ...ask });
  return read?.kind === "link" || read?.kind === "workspace" ? null : read;
}

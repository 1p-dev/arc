import { useCallback, useMemo } from "react";
import { useLocation, useNavigate, useSearchParams, type To } from "react-router-dom";
import { useIsHarnessChat } from "@/lib/harness-chat";
import { applicableAreas, requestedItem, resolvePage } from "./chat-settings-address";
import { rememberChatSettingsOpener } from "./chat-settings-opener";
import type { ChatSettingsArea, ChatSettingsChat } from "./contract";
import { CHAT_SETTINGS_AREAS, CHAT_SETTINGS_OPENS_ON } from "./tabs";

/**
 * Where the open modal and its page live: the chat's address carries
 * `?settings=<section>/<page>` (or `?settings=<section>` for its first page),
 * so a link opens the modal on a page, the browser's Back closes it, and a
 * reload keeps it. (A query and not a path segment: the chat's path is its
 * session key, whose depth varies, so a segment after it would be read as part
 * of the key.)
 *
 * The modal is open while the parameter is present. What an address that names
 * no page exactly opens is `resolvePage`'s rule (`chat-settings-address.ts`):
 * the nearest page that applies, and an empty value the first page of This
 * chat (of All chats on the new chat page, which has no chat yet). A link from before the sections (`?settings=compaction`,
 * `?settings=pinned-items`) opens that section's first page.
 */
export const CHAT_SETTINGS_PARAM = "settings";

/**
 * The query as the address shows it, with a page's slash as a slash (`?settings=compaction/history`) rather than the
 * `%2F` URLSearchParams writes: the same address once read, and the one the docs give and a person types.
 */
function searchOf(params: URLSearchParams): string {
  const query = params.toString().replace(/%2F/gi, "/");
  return query ? `?${query}` : "";
}

/** Set on the history entry that opening the modal pushed, so closing it can step back over that entry. */
const OPENED_HERE = "chatSettingsOpenedHere";
const OPENED_HERE_STATE = { [OPENED_HERE]: true };

export type ChatSettingsRoute = {
  /** The areas this chat is shown, each with the sections and pages that apply to it, in the list's order. */
  areas: readonly ChatSettingsArea[];
  /** The area an address that names no section opens, and the gear opens. */
  opensOn: string;
  /** At least one page applies: with none, nothing offers the modal. */
  available: boolean;
  isOpen: boolean;
  /** The page on screen while the modal is open, as its address (`<section>/<page>`). */
  activePage: string | null;
  /** The setting the address names on that page (`<section>/<page>/<item>`), which the page brings into view. */
  activeItem: string | null;
  /** Opens the modal on an address (a section or a page), This chat's first page by default (All chats' with no chat). */
  open: (address?: string, returnFocusTo?: HTMLElement | null) => void;
  selectPage: (address: string) => void;
  close: () => void;
  /** The address that opens the modal on a page, for a real link. */
  linkTo: (address?: string) => To;
  /** The history state a link to the modal carries, so its close steps back. */
  linkState: typeof OPENED_HERE_STATE;
};

export function useChatSettingsRoute(
  chat: ChatSettingsChat,
  allAreas: readonly ChatSettingsArea[] = CHAT_SETTINGS_AREAS,
  opensOn: string = CHAT_SETTINGS_OPENS_ON,
): ChatSettingsRoute {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { sessionKey, readOnly } = chat;
  // A harness chat's pages are decided by what the runtime says the chat is, never by its key's spelling.
  const harnessChat = useIsHarnessChat(sessionKey);
  const areas = useMemo(
    () => applicableAreas(allAreas, { sessionKey, readOnly, harnessChat }),
    [allAreas, sessionKey, readOnly, harnessChat],
  );
  const requested = params.get(CHAT_SETTINGS_PARAM);
  const isOpen = requested !== null && areas.length > 0;
  const activePage = isOpen ? (resolvePage(areas, requested, opensOn)?.address ?? null) : null;
  const activeItem = isOpen ? requestedItem(requested) : null;
  const firstPage = resolvePage(areas, null, opensOn)?.address ?? "";
  const openedHere = (location.state as Record<string, unknown> | null)?.[OPENED_HERE] === true;

  const withPage = useCallback(
    (address: string) => {
      const next = new URLSearchParams(params);
      next.set(CHAT_SETTINGS_PARAM, address);
      return next;
    },
    [params],
  );

  const open = useCallback(
    (address?: string, returnFocusTo?: HTMLElement | null) => {
      rememberChatSettingsOpener(returnFocusTo);
      navigate({ search: searchOf(withPage(address ?? firstPage)) }, { state: OPENED_HERE_STATE });
    },
    [firstPage, navigate, withPage],
  );

  // Switching pages replaces the entry, so Back leaves the modal and does not walk back through the pages.
  const selectPage = useCallback(
    (address: string) => navigate({ search: searchOf(withPage(address)) }, { replace: true, state: location.state }),
    [location.state, navigate, withPage],
  );

  const close = useCallback(() => {
    if (openedHere) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete(CHAT_SETTINGS_PARAM);
    navigate({ search: searchOf(next) }, { replace: true });
  }, [navigate, openedHere, params]);

  const linkTo = useCallback(
    (address?: string): To => ({
      pathname: location.pathname,
      search: searchOf(withPage(address ?? firstPage)),
    }),
    [firstPage, location.pathname, withPage],
  );

  return {
    areas,
    opensOn,
    available: areas.length > 0,
    isOpen,
    activePage,
    activeItem,
    open,
    selectPage,
    close,
    linkTo,
    linkState: OPENED_HERE_STATE,
  };
}

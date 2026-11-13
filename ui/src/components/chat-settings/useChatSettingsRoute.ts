import { useCallback, useMemo } from "react";
import { useLocation, useNavigate, useSearchParams, type To } from "react-router-dom";
import { rememberChatSettingsOpener } from "./chat-settings-opener";
import type { ChatSettingsChat, ChatSettingsTab } from "./contract";
import { CHAT_SETTINGS_TABS } from "./tabs";

/**
 * Where the open modal and its tab live: the chat's address carries
 * `?settings=<tab id>`, so a link opens the modal on a tab, the browser's Back
 * closes it, and a reload keeps it. (A query and not a path segment: the chat's
 * path is its session key, whose depth varies, so a segment after it would be
 * read as part of the key.)
 *
 * The modal is open while the parameter is present. An unknown or inapplicable
 * id opens the first tab that applies, and an empty value does the same.
 */
export const CHAT_SETTINGS_PARAM = "settings";

/** Set on the history entry that opening the modal pushed, so closing it can step back over that entry. */
const OPENED_HERE = "chatSettingsOpenedHere";
const OPENED_HERE_STATE = { [OPENED_HERE]: true };

export type ChatSettingsRoute = {
  /** The tabs that apply to this chat, in the list's order. */
  tabs: readonly ChatSettingsTab[];
  /** At least one tab applies: with none, nothing offers the modal. */
  available: boolean;
  isOpen: boolean;
  /** The tab on screen while the modal is open. */
  activeTabId: string | null;
  open: (tabId?: string, returnFocusTo?: HTMLElement | null) => void;
  selectTab: (tabId: string) => void;
  close: () => void;
  /** The address that opens the modal on a tab, for a real link. */
  linkTo: (tabId?: string) => To;
  /** The history state a link to the modal carries, so its close steps back. */
  linkState: typeof OPENED_HERE_STATE;
};

export function useChatSettingsRoute(
  chat: ChatSettingsChat,
  allTabs: readonly ChatSettingsTab[] = CHAT_SETTINGS_TABS,
): ChatSettingsRoute {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { sessionKey, readOnly } = chat;
  const tabs = useMemo(
    () => allTabs.filter((tab) => tab.appliesTo({ sessionKey, readOnly })),
    [allTabs, sessionKey, readOnly],
  );
  const requested = params.get(CHAT_SETTINGS_PARAM);
  const isOpen = requested !== null && tabs.length > 0;
  const activeTabId = isOpen ? (tabs.find((tab) => tab.id === requested) ?? tabs[0]).id : null;
  const firstTabId = tabs[0]?.id ?? "";
  const openedHere = (location.state as Record<string, unknown> | null)?.[OPENED_HERE] === true;

  const withTab = useCallback(
    (tabId: string) => {
      const next = new URLSearchParams(params);
      next.set(CHAT_SETTINGS_PARAM, tabId);
      return next;
    },
    [params],
  );

  const open = useCallback(
    (tabId?: string, returnFocusTo?: HTMLElement | null) => {
      rememberChatSettingsOpener(returnFocusTo);
      setParams(withTab(tabId ?? firstTabId), { state: OPENED_HERE_STATE });
    },
    [firstTabId, setParams, withTab],
  );

  // Switching tabs replaces the entry, so Back leaves the modal and does not walk back through the tabs.
  const selectTab = useCallback(
    (tabId: string) => setParams(withTab(tabId), { replace: true, state: location.state }),
    [location.state, setParams, withTab],
  );

  const close = useCallback(() => {
    if (openedHere) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete(CHAT_SETTINGS_PARAM);
    setParams(next, { replace: true });
  }, [navigate, openedHere, params, setParams]);

  const linkTo = useCallback(
    (tabId?: string): To => ({
      pathname: location.pathname,
      search: `?${withTab(tabId ?? firstTabId).toString()}`,
    }),
    [firstTabId, location.pathname, withTab],
  );

  return {
    tabs,
    available: tabs.length > 0,
    isOpen,
    activeTabId,
    open,
    selectTab,
    close,
    linkTo,
    linkState: OPENED_HERE_STATE,
  };
}

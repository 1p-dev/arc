import type { To } from "react-router-dom";
import { chatPathForSessionKey, sessionKeyFromChatPath } from "@/lib/chat-routes";
import { withPresentationSearch } from "@/lib/presentation";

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

/** The chat's Account pool page (`?settings=account-pool`). */
export const CHAT_POOL_SETTINGS_ADDRESS = "account-pool";

/** Set on the history entry that opening the modal pushed, so closing it can step back over that entry. */
export const OPENED_HERE = "chatSettingsOpenedHere";
export const OPENED_HERE_STATE = { [OPENED_HERE]: true };

/**
 * The query as the address shows it, with a page's slash as a slash (`?settings=compaction/history`) rather than the
 * `%2F` URLSearchParams writes: the same address once read, and the one the docs give and a person types.
 */
export function searchOf(params: URLSearchParams): string {
  const query = params.toString().replace(/%2F/gi, "/");
  return query ? `?${query}` : "";
}

/**
 * A link to a page of one chat's settings, from wherever that chat is shown. The settings open for the chat the address
 * names, and a chat also shows beside other pages (the side chat, a job's team), another chat's among them: there the
 * link goes to the chat's own address, so it never opens another chat's settings.
 */
export function linkToChatSettings(
  location: { pathname: string; search: string },
  sessionKey: string,
  address: string,
): { to: To; state?: typeof OPENED_HERE_STATE } {
  if (sessionKeyFromChatPath(location.pathname) !== sessionKey) {
    const target = `${chatPathForSessionKey(sessionKey)}?${CHAT_SETTINGS_PARAM}=${address}`;
    return { to: withPresentationSearch(target, location.search) };
  }
  const params = new URLSearchParams(location.search);
  params.set(CHAT_SETTINGS_PARAM, address);
  return { to: { pathname: location.pathname, search: searchOf(params) }, state: OPENED_HERE_STATE };
}

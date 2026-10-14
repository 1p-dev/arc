import { createHash } from "node:crypto";

/**
 * Which chat is asking, as a person's own browser is told it.
 *
 * Sidekick's extension attaches to one tab at a time, and "the tab the run is
 * in" is a chat's, not the browser's: a new chat that names no tab starts in
 * the tab in front of the person rather than in the tab another chat was last
 * working in (operator, 2026-09-21: a second tab, a new chat beside it, "click
 * any link", and the click landed in the first chat's tab). The extension can
 * only keep a tab per chat if it is told which chat a request came from, and
 * this is that: `chat` on `browser.proxy` and on `browser.cdp` attach.
 *
 * A digest and not the session key, because the key names an agent, a project
 * and a conversation, and the browser needs none of that: it compares tokens
 * and does nothing else with them. Sixteen characters is plenty to tell a
 * person's chats apart and short enough to keep fifty of in session storage.
 *
 * An extension from before this ignores the field, and an instance from before
 * this sends none and gets the old one-slot rule, so neither side has to move
 * first.
 */
export function sidekickChatToken(sessionKey: string | undefined | null): string | undefined {
  const key = sessionKey?.trim();
  if (!key) {
    return undefined;
  }
  return createHash("sha256").update(`sidekick-chat:${key}`).digest("hex").slice(0, 16);
}

/**
 * The share links the person pasted into a composer in this tab. A composer can also hold words the page or an agent
 * put there (a restored draft, a suggested message), which look the same once sent. So a message says that the person
 * gave its links (`typedInComposer`) only when each of them came in by a paste of theirs. Nothing is stored: after a
 * reload, or with a link that came in any other way, the message does not say so.
 */
import { SHARE_JOIN_PATH_PREFIX } from "@/lib/sharing-vocabulary";

const SHARE_LINK = new RegExp(`https?://[^\\s"'<>()]*?${SHARE_JOIN_PATH_PREFIX}[\\w-]+`, "g");

const pasted = new Set<string>();

function shareLinksIn(text: string): string[] {
  return text.match(SHARE_LINK) ?? [];
}

/** The person pasted this text into the composer. */
export function notePastedShareLinks(text: string): void {
  for (const link of shareLinksIn(text)) pasted.add(link);
}

/** Whether the text holds a share link, and the person pasted every one it holds. */
export function pastedEveryShareLink(text: string): boolean {
  const links = shareLinksIn(text);
  return links.length > 0 && links.every((link) => pasted.has(link));
}

export function resetPastedShareLinksForTests(): void {
  pasted.clear();
}

/**
 * Peer text in an operator bell (security code review AG-4). A bell is the one
 * surface where a member's chosen name, or an owner's chosen share name, reaches
 * the person outside the sharing components, and it fans out to channels that
 * render markdown (Telegram, Matrix, Mattermost, Feishu, Google Chat, Nextcloud
 * Talk). So the text is drawn quoted, with the characters that make markdown
 * links, emphasis, code and headings removed: JSON quoting alone leaves
 * `[Open Sharing](https://...)` a live link on those channels.
 */

// Brackets go, so no link or image can form; parentheses stay, the member
// naming `<agent> (<person>, <installation>)` uses them.
const MARKDOWN_ACTIVE = /[\\`*_~[\]<>#|]/g;

/** `"<text>"` with markdown's active characters removed and runs of space folded. */
export function bellQuoted(text: string, fallback: string): string {
  const plain = text.replace(MARKDOWN_ACTIVE, "").replace(/\s+/g, " ").trim();
  return JSON.stringify(plain || fallback);
}

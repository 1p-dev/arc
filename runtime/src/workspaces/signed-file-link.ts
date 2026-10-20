/**
 * What a signed file link signs: its `sig` is the HMAC-SHA256 of this message,
 * keyed by the signing device's operator token (or the runtime token). The
 * workspace-file and media-file routes check it (`gateway/player-one-http/handler.ts`),
 * and the browser and the card media (`ui-cards/media.ts`) mint it.
 *
 * A plain link signs `<expires>:<workspaceId>:<path>`. A link minted for the
 * PowerPoint preview signs its `preview` value as well, so a plain link cannot
 * be turned into a preview by adding the parameter, and a preview link cannot
 * be turned into a read of the deck by removing it (adversarial review of
 * Download as PDF, 2026-10-20). The grant goes first because the path, which
 * comes last, may hold any character; `expires` is a number, so a plain message
 * never starts with the grant's prefix, and the value is percent-encoded, so it
 * holds no colon.
 *
 * Imports nothing. The browser's copy is `ui/src/lib/signed-file-link.ts`,
 * pinned to this one by `signed-file-link.ui-parity.test.ts`.
 */
export function signedFileLinkMessage(link: {
  expires: number;
  workspaceId: string;
  path: string;
  /** The link's `preview` parameter; null or absent when it has none. */
  preview?: string | null;
}): string {
  const plain = `${link.expires}:${link.workspaceId}:${link.path}`;
  return link.preview === undefined || link.preview === null
    ? plain
    : `preview=${encodeURIComponent(link.preview)}:${plain}`;
}

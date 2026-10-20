/**
 * What a signed workspace-file link signs (`gateway.signedUrl`): its `sig` is
 * the HMAC-SHA256 of this message under the device's token. A link minted for
 * the PowerPoint preview signs its `preview` value too, so the runtime serves
 * the converted PDF only to a link minted for it, and the deck itself only to a
 * link minted without it.
 *
 * A copy of `runtime/src/workspaces/signed-file-link.ts`, which says why the
 * message has this shape; the UI cannot import it, so
 * `signed-file-link.ui-parity.test.ts` there pins the two together.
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

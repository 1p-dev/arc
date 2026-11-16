/**
 * What a permission request's entry carries for sharing, read once: the share
 * member whose words started the turn that raised it (finding 5), and the link
 * an approved share `create` made (D7). The link is read only from the entry's
 * `copy`, under the copy box's bounds, and only when it is a share link the page
 * would draw (finding 28).
 */

import { copyBoxFromEntryData } from "@/lib/a2a-copy-box";
import { isReadonlyCopyLink, isShareJoinLink } from "@/lib/sharing-vocabulary";
import { asRow, readId } from "./wire-read";

export type PromptedBy = { shareId: string; participantId: string; name: string };

export function readPromptedBy(data: Record<string, unknown> | undefined): PromptedBy | null {
  const row = asRow(data?.promptedBy);
  const shareId = row ? readId(row.shareId) : null;
  const participantId = row ? readId(row.participantId) : null;
  const name = row ? readId(row.name) : null;
  return shareId && participantId && name ? { shareId, participantId, name } : null;
}

export function shareLinkFromEntryCopy(copy: unknown): string | null {
  const box = copyBoxFromEntryData(copy);
  // A share's link, or a read-only copy's: each by its own guard.
  return box && box.kind === "share_link" && (isShareJoinLink(box.value) || isReadonlyCopyLink(box.value))
    ? box.value
    : null;
}

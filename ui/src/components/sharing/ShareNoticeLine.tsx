/**
 * A share notice in the chat, in a sentence the person reads (operator,
 * 2026-10-27: 'This chat shared files: share "Project files" (id …);
 * documents "…"; by operator.' was "ugly and hard to read").
 *
 * The runtime's text stays the model's (ids, quoted names, member markers);
 * this line is composed here from the notice's data, so the person never reads
 * an id. A name another instance chose (a member, an installation, a share name
 * from the owner, a filename) is drawn with `PeerText`, never as markup. An
 * event this browser does not know falls back to the runtime's text.
 */

import { Bell } from "lucide-react";
import type { ReactNode } from "react";
import { Notice, NoticeText } from "@/components/ui/notice";
import { PeerText } from "./PeerText";
import { shareNoticeParts, type ShareNoticePart } from "./share-notice-words";
import { readString } from "./wire-read";

/** Plain words as text, a name another instance chose inside `PeerText`. */
function render(parts: ShareNoticePart[]): ReactNode {
  return parts.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      <PeerText key={index} value={part.peer} clip={false} className={part.strong ? "font-medium text-foreground" : undefined} />
    ),
  );
}

export function ShareNoticeLine({ data, text }: { data: Record<string, unknown> | undefined; text: string }) {
  const parts = shareNoticeParts(data);
  return (
    <Notice thread tone="neutral" role="status" data-share-notice={readString(data?.event) || undefined}>
      <Bell aria-hidden="true" />
      <NoticeText>{parts ? render(parts) : text}</NoticeText>
    </Notice>
  );
}

/**
 * The line at the top of a chat brought in from another assistant:
 * "Imported from ChatGPT on 12 Nov 2026" (operator, 2026-11-12).
 *
 * Drawn from the `chat-import` entry's data. Its text is the model's ("the
 * replies before this point were written by ChatGPT, not by you") and is read
 * only for the day, by an entry written before the data carried the time. The
 * source's name is the export's, so it is drawn as literal text in `<bdi>`.
 */

import { Import } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import { readChatImportNotice } from "@/lib/imported-reply";

const DAY_FORMAT: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

export function ChatImportLine({ data, text }: { data: Record<string, unknown> | undefined; text: string }) {
  const notice = readChatImportNotice(data, text);
  const day = notice.importedAt?.toLocaleDateString(undefined, DAY_FORMAT);
  return (
    <Notice thread tone="neutral" role="status" data-testid="chat-import-line">
      <Import aria-hidden="true" />
      <NoticeText>
        {notice.source ? (
          <>
            Imported from <bdi className="font-medium text-foreground">{notice.source}</bdi>
          </>
        ) : (
          "Imported from another assistant"
        )}
        {day ? ` on ${day}` : null}
      </NoticeText>
    </Notice>
  );
}

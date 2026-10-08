import { FileWarning } from "lucide-react";

import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { formatBytes } from "@/lib/bytes";

/** A message or tool result too large to load into the chat: said on the notice surface, where it would have been. */
export function ChatHistoryOmissionNotice({
  subject,
  bytes,
  thread,
  className,
}: {
  subject: "message" | "result";
  bytes?: number;
  /** In the chat thread (a message), with the cards' 12 px above and below; a tool result sits in its tool's panel. */
  thread?: boolean;
  className?: string;
}) {
  const size = bytes === undefined ? "" : formatBytes(bytes);

  return (
    <Notice role="note" thread={thread} className={className}>
      <FileWarning aria-hidden="true" />
      <NoticeTitle>Large {subject} not displayed</NoticeTitle>
      <NoticeText>
        {size
          ? `The complete ${size} ${subject} is still stored in the session transcript. It was not loaded here to keep this chat responsive.`
          : `The complete ${subject} is still stored in the session transcript. It was not loaded here to keep this chat responsive.`}
      </NoticeText>
    </Notice>
  );
}

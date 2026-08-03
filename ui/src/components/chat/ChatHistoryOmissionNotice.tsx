import { FileWarning } from "lucide-react";

import { formatBytes } from "@/lib/bytes";
import { cn } from "@/lib/utils";

export function ChatHistoryOmissionNotice({
  subject,
  bytes,
  className,
}: {
  subject: "message" | "result";
  bytes?: number;
  className?: string;
}) {
  const size = bytes === undefined ? "" : formatBytes(bytes);

  return (
    <div
      role="note"
      className={cn(
        "flex items-start gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-2 text-muted-foreground",
        className,
      )}
    >
      <FileWarning aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">
          Large {subject} not displayed
        </p>
        <p className="mt-0.5 text-[11px] leading-relaxed">
          {size
            ? `The complete ${size} ${subject} is still stored in the session transcript. It was not loaded here to keep this chat responsive.`
            : `The complete ${subject} is still stored in the session transcript. It was not loaded here to keep this chat responsive.`}
        </p>
      </div>
    </div>
  );
}

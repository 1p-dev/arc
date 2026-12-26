import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";

/** Something could not be read: said in place of what it would have shown, with a way to ask again. */
export function ReadFailed({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <Notice role="alert" tone="warning" data-voice-read-failed>
      <AlertTriangle aria-hidden="true" />
      <NoticeText>{children}</NoticeText>
      <NoticeEnd>
        <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={onRetry}>
          Try again
        </Button>
      </NoticeEnd>
    </Notice>
  );
}

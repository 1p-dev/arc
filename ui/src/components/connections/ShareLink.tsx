import { Copy } from "lucide-react";

import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

/**
 * A URL the operator has to get out of Player One and into a message to someone.
 *
 * The visible label is inside the button's accessible name rather than replaced
 * by an `aria-label`, so "click Copy link" works for someone driving by voice
 * (WCAG 2.5.3).
 */
export function ShareLink({ url, label, className }: { url: string; label: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <code
        className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
        title={url}
        translate="no"
      >
        {url}
      </code>
      <button
        type="button"
        onClick={() => copyText(url, label)}
        className="flex h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8"
      >
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        Copy {label.toLowerCase()}
      </button>
    </div>
  );
}

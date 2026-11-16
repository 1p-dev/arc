import { Copy } from "lucide-react";

import { CopyablePrompt } from "@/components/CopyablePrompt";
import { copyText, sayCopied } from "@/lib/copy-text";
import { cn } from "@/lib/utils";

/**
 * A URL the operator has to get out of Player One and into a message to someone.
 *
 * The visible label is inside the button's accessible name rather than replaced
 * by an `aria-label`, so "click Copy link" works for someone driving by voice
 * (WCAG 2.5.3).
 *
 * With `clickToCopy` the link itself copies too, clicked anywhere or with Enter
 * or Space, through the app's one click-to-copy component (`CopyablePrompt`),
 * and says so as the Copy button does (Frank, 2026-11-16, the Share dialog).
 */
export function ShareLink({
  url,
  label,
  className,
  clickToCopy = false,
}: {
  url: string;
  label: string;
  className?: string;
  clickToCopy?: boolean;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      {clickToCopy ? (
        <CopyablePrompt
          text={url}
          copyWhat={label.toLowerCase()}
          line
          onCopied={() => sayCopied(label)}
          className="min-w-0 flex-1 rounded-md px-2"
        />
      ) : (
        <code
          className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
          title={url}
          translate="no"
        >
          {url}
        </code>
      )}
      <button
        type="button"
        data-share-link-copy
        onClick={() => copyText(url, label)}
        className="flex h-11 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8"
      >
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        Copy {label.toLowerCase()}
      </button>
    </div>
  );
}

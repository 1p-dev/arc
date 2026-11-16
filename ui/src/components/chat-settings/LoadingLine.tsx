import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

/**
 * A page's "Loading …" line in the Chat settings modal: nothing for the first {@link LOADER_DELAY_MS}, then the
 * spinner and its words, so a read that answers quickly never flashes it (Frank, 2026-11-13). Mount it for exactly as
 * long as the read lasts; a page that holds the last list it read shows that instead (`last-seen.ts`).
 */
export function LoadingLine({ children }: { children: ReactNode }) {
  const shown = useDelayedTrue(true, LOADER_DELAY_MS);
  if (!shown) return null;
  return (
    <p role="status" data-chat-settings-loading className="flex items-center gap-2 text-xs text-muted-foreground">
      <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
      {children}
    </p>
  );
}

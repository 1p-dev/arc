// One-time announcement modal on the homepage. Dismissal is persisted in
// localStorage under a VERSIONED key — when we want to ship a new announcement,
// bump STORAGE_KEY (e.g. v2-…) and the next visit shows the new one once,
// without re-showing old ones. SSR-safe (read happens in a lazy initialiser +
// guarded for window).

import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

// Bump the version segment when you want a NEW announcement to show once to
// everyone (old dismissals don't carry across).
const STORAGE_KEY = "player-one:home-announcement:v1-beta-community:dismissed";

function readDismissed(): boolean {
  if (typeof window === "undefined") return true; // SSR: never show
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    // localStorage blocked (private mode, quota, etc.) — treat as dismissed so we don't keep showing.
    return true;
  }
}

function markDismissed(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, "1");
  } catch {
    // best-effort; if storage is blocked we just won't remember.
  }
}

/** True while this browser has not yet dismissed the announcement, so another
 *  home-page modal (the model news) can wait its turn instead of stacking. */
export function isHomeAnnouncementPending(): boolean {
  return !readDismissed();
}

export default function HomeAnnouncementModal() {
  // Lazy initialiser — runs once on first render, no flicker.
  const [open, setOpen] = useState(() => !readDismissed());

  const dismiss = () => {
    markDismissed();
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) dismiss(); }}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>Player One is growing, with you</DialogTitle>
          <DialogDescription className="sr-only">A quick note on what's coming in the beta.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
          <p>
            Over the next month, we're opening up more ways to get support, collaborate and share feedback. That includes a new community for our first account members, and fortnightly product calls focused on specific use cases.
          </p>
          <p>
            More details soon. Thanks for being here early.
          </p>
        </div>
        <DialogFooter>
          <Button onClick={dismiss} autoFocus>Got it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

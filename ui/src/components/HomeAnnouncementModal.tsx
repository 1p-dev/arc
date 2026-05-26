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
const STORAGE_KEY = "easy:home-announcement:v1-beta-community:dismissed";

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
          <DialogTitle>Easy is growing — with you</DialogTitle>
          <DialogDescription className="sr-only">A short note about what's coming in the beta phase.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
          <p>
            As part of this beta phase, we'll be inviting you to more support, collaboration and feedback in the coming month — including a new community we're launching for our first account members, and bi-weekly product use calls where we'll address specific use cases.
          </p>
          <p>
            More details coming soon. Thanks for being here early.
          </p>
        </div>
        <DialogFooter>
          <Button onClick={dismiss} autoFocus>Got it</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useSyncExternalStore } from "react";
import { fileDraftState, subscribeFileDrafts, type NotStored } from "@/lib/file-tab-drafts";
import { cn } from "@/lib/utils";

// "May": Arc only knows what looks like a key.
const WHY_NO_DRAFT: Record<NotStored, string> = {
  key: "may hold a key",
  size: "too big to keep",
  refused: "browser won't store it",
};

/** On a file's tab: the file has edits that are not saved, and why no draft of them outlasts a reload, if none does. */
export function UnsavedMark({ workspaceId, path, narrow }: { workspaceId: string; path: string; narrow: boolean }) {
  const state = useSyncExternalStore(subscribeFileDrafts, () => fileDraftState({ workspaceId, path }));
  if (!state) return null;
  const chip = "shrink-0 border border-border bg-muted/60 py-0.5 text-[10px] font-medium text-muted-foreground";
  if (state === "stored") return <span className={cn(chip, "rounded-full", narrow ? "px-1.5" : "px-2")}>Unsaved</span>;
  return (
    // A phone has no room for the reason on one line, so it stands on two.
    <span data-no-draft="" className={cn(chip, narrow ? "flex flex-col rounded-lg px-1.5 text-left leading-tight" : "rounded-full px-2")}>
      <span>Unsaved, no draft: </span>
      <span>{WHY_NO_DRAFT[state]}</span>
    </span>
  );
}

import { useEffect, useMemo } from "react";
import { toast } from "sonner";
import {
  discardFileDraft,
  draftHolder,
  fileDraftNotSaved,
  fileDraftSaved,
  hasFileDraft,
  keepFileDraft,
  leaveFileDraft,
  openFileDraft,
  sameFile,
  type DraftFile,
  type DraftHolder,
} from "@/lib/file-tab-drafts";

const LEFT_WITH_DRAFT = "Not saved. Your changes are kept as a draft.";
const LEFT_WITHOUT_DRAFT = "Not saved. Reloading Arc would lose your changes.";

/**
 * A file tab's draft (lib/file-tab-drafts.ts) for the pane that edits the file: what it keeps, takes up again and lets
 * go of, and the line that says so when the pane goes away or moves to another file with edits not saved.
 */
export function useFileTabDraft({ workspaceId, path }: DraftFile) {
  const holder = useMemo(() => draftHolder({ workspaceId, path }), [workspaceId, path]);
  const saves = useMemo(() => ({ holder, running: false }), [holder]);

  useEffect(() => {
    backOnScreen(holder.file);
    return () => {
      const kept = leaveFileDraft(holder);
      // While a save runs there may soon be nothing unsaved: `saving(false)` looks again.
      if (kept && !saves.running) sayLeft(holder, kept.stored);
    };
  }, [holder, saves]);

  return useMemo(
    () => ({
      /** The draft kept for this file, if any, given the file's text now. */
      open: (fileText: string) => openFileDraft(holder, fileText),
      keep: (text: string, fileText: string) => keepFileDraft(holder, text, fileText),
      discard: () => discardFileDraft(holder),
      saving: (running: boolean) => {
        saves.running = running;
        if (running || !holder.left) return;
        const kept = leaveFileDraft(holder);
        if (kept) sayLeft(holder, kept.stored);
      },
      /** The text is in the file. True when more was typed while it was being written. */
      saved: (text: string) => fileDraftSaved(holder, text),
      /** The save failed, and the file is still `fileText`. */
      notSaved: (fileText: string) => fileDraftNotSaved(holder, fileText),
    }),
    [holder, saves],
  );
}

let left: Array<{ holder: DraftHolder; stored: boolean }> = [];
let saying: ReturnType<typeof setTimeout> | null = null;

/**
 * One line for all the files left together: leaving a page takes its panes away one after another, so the line waits
 * until all have gone. The more worrying line wins.
 */
function sayLeft(holder: DraftHolder, stored: boolean): void {
  left.push({ holder, stored });
  saying ??= setTimeout(() => {
    // Signing out drops the drafts, and then there is nothing to say.
    const gone = left.filter((one) => hasFileDraft(one.holder));
    left = [];
    saying = null;
    if (gone.length) toast(gone.every((one) => one.stored) ? LEFT_WITH_DRAFT : LEFT_WITHOUT_DRAFT);
  }, 0);
}

/** The file is drawn again in the same step it went (the tabs changed side): it was not left. */
function backOnScreen(file: DraftFile): void {
  const index = left.findIndex(({ holder }) => sameFile(holder.file, file));
  if (index >= 0) left.splice(index, 1);
}

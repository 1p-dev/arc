import type { ReactNode } from "react";
import {
  EditorToolbar,
  MarkdownAssetsContext,
  MarkdownEditorContent,
  MarkdownEditorRoot,
  type MarkdownAssets,
} from "@/components/MarkdownEditor";

/**
 * A Markdown file edited in a tab beside the chat: the site's rich editor
 * (the one the workspace file pop-up uses), its formatting toolbar under the
 * band, and the page in the tab's width. Save and cancel are on the band.
 * Loaded only when a Markdown file is edited, as the pop-up's is (#845).
 */
export function FileTabRichEditor({
  value,
  onChange,
  toolbarEnd,
  assets,
}: {
  value: string;
  onChange: (next: string) => void;
  /** At the toolbar's right end: the rich and raw switch. */
  toolbarEnd: ReactNode;
  /** The file's folder and signed links, so its own pictures draw in the editor as in the read view. */
  assets?: MarkdownAssets;
}) {
  return (
    <MarkdownAssetsContext.Provider value={assets ?? null}>
    <MarkdownEditorRoot value={value} onChange={onChange}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-3 scrollbar-none">
          <EditorToolbar />
          <div className="flex-1" />
          {toolbarEnd}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-6 py-6">
            <MarkdownEditorContent
              className="prose prose-base dark:prose-invert min-h-[50vh] max-w-none focus:outline-none"
              placeholder="Start writing..."
            />
          </div>
        </div>
      </div>
    </MarkdownEditorRoot>
    </MarkdownAssetsContext.Provider>
  );
}

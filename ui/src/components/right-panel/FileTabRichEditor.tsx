import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { MarkdownPlugin } from "@platejs/markdown";
import { useEditorRef } from "platejs/react";
import { EditorToolbar, MarkdownEditorContent, MarkdownEditorRoot } from "@/components/MarkdownEditor";
import "@/components/markdown/file-editor.css";
import { MarkdownAssetsContext, type MarkdownAssets } from "@/components/markdown/plugins";
import { QuietScroller } from "@/components/QuietScroller";
import { FILE_PAGE_MARGIN } from "@/components/workspace/file-page-margin";
import { cn } from "@/lib/utils";
import { anchorScroller } from "@/lib/reading-anchor/dom";
import { anchorAtTop, offsetAtY, scrollTopFor } from "@/lib/reading-anchor/geometry";
import { lfText } from "@/lib/reading-anchor/source-text";
import { useAnchorHandoff } from "./anchor-handoff";
import { plateFirstPointInView, plateGroups, plateOffsetOf, platePointAt, plateSegments } from "./plate-reading-anchor";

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
  const scrollerRef = useRef<HTMLDivElement>(null);
  return (
    <MarkdownAssetsContext.Provider value={assets ?? null}>
    <MarkdownEditorRoot value={value} onChange={onChange} autoFocus={false}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-3 scrollbar-none">
          <EditorToolbar />
          <div className="flex-1" />
          {toolbarEnd}
        </div>
        <QuietScroller ref={scrollerRef} frameClassName="flex-1" className="overflow-y-auto" {...anchorScroller}>
          <div className={cn("py-6", FILE_PAGE_MARGIN)}>
            <MarkdownEditorContent
              className="prose prose-base dark:prose-invert md-file-editor min-h-[50vh] max-w-none focus:outline-none"
              placeholder="Start writing..."
            />
          </div>
        </QuietScroller>
      </div>
      {/* Last, so the editor's blocks are drawn and mapped to the page before it measures them. */}
      <RichEditorAnchor scrollerRef={scrollerRef} opening={value} />
    </MarkdownEditorRoot>
    </MarkdownAssetsContext.Provider>
  );
}

/**
 * Opens the editor at the reader's place, as the text editors do (text-editor-anchor.ts): scrolled so the Markdown
 * block that was at the top of the last view is at the top here, the caret on the first block in view or on the
 * double-clicked word, focused without scrolling. Its own place is read from the Markdown it serialises to, which is
 * the draft the next view shows.
 */
function RichEditorAnchor({ scrollerRef, opening }: { scrollerRef: RefObject<HTMLDivElement | null>; opening: string }) {
  const editor = useEditorRef();
  const handoff = useAnchorHandoff();
  const openingRef = useRef(opening);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const anchor = handoff?.take() ?? null;
    const text = lfText(openingRef.current);
    const groups = plateGroups(editor, openingRef.current);
    const segments = plateSegments(editor, scroller, groups);
    if (anchor) scroller.scrollTop = scrollTopFor(segments, anchor, scroller.scrollHeight - scroller.clientHeight);
    const point =
      (anchor?.caret != null ? platePointAt(editor, groups, text, anchor.caret) : plateFirstPointInView(editor, scroller)) ??
      platePointAt(editor, groups, text, offsetAtY(segments, scroller.scrollTop + scroller.clientHeight / 3));
    if (!handoff || handoff.takeFocus()) {
      if (point) editor.tf.select(point);
      editor.tf.focus();
    }
    return handoff?.register({
      capture: () => {
        const markdown = editor.getApi(MarkdownPlugin).markdown.serialize();
        const now = plateGroups(editor, markdown);
        const caret = editor.selection ? plateOffsetOf(editor, now, lfText(markdown), editor.selection.focus) : null;
        return anchorAtTop(plateSegments(editor, scroller, now), scroller.scrollTop, caret);
      },
    });
  }, [editor, handoff, scrollerRef]);
  return null;
}

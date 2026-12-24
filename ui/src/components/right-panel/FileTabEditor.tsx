import { Suspense, useRef, type ReactNode } from "react";
import { AutoGrowTextarea, ModeToggle } from "@/components/md-editor-controls";
import CodeEditor from "@/components/workspace/CodeEditor";
import { FILE_PAGE_MARGIN } from "@/components/workspace/file-page-margin";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { isCodeFile, isMarkdownFile } from "@/lib/file-edit";
import { cn } from "@/lib/utils";
import { QuietScroller } from "@/components/QuietScroller";
import { anchorScroller } from "@/lib/reading-anchor/dom";
import type { MarkdownAssets } from "@/components/markdown/plugins";
import { useTextEditorAnchor } from "./text-editor-anchor";

const FileTabRichEditor = lazyWithRetry(() =>
  import("./FileTabRichEditor").then((module) => ({ default: module.FileTabRichEditor })),
);

export type FileTabEditorMode = "rich" | "markdown";

/**
 * Editing a text file in its tab (operator, 2026-10-13): Markdown in the rich
 * editor with a switch to its raw text, code in the code editor, any other
 * text as plain text. The same editors the workspace file pop-up uses, laid
 * out for the tab; the pane owns the draft, saving and the band's buttons.
 * Each editor opens at the reader's place (anchor-handoff.ts) and focuses
 * itself there, so none of them is focused on mount.
 */
export function FileTabEditor({
  value,
  onChange,
  fileName,
  mimeType,
  editorMode,
  onEditorModeChange,
  assets,
}: {
  value: string;
  onChange: (next: string) => void;
  fileName: string;
  mimeType: string;
  editorMode: FileTabEditorMode;
  onEditorModeChange: (mode: FileTabEditorMode) => void;
  /** The file's folder and signed links, for its pictures in the rich editor. */
  assets?: MarkdownAssets;
}) {
  const plain = (
    <AutoGrowTextarea
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="w-full resize-none bg-transparent font-mono text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none"
      placeholder="Edit file..."
      aria-label={`Edit ${fileName}`}
    />
  );

  if (isMarkdownFile(fileName, mimeType)) {
    const toggle = <ModeToggle mode={editorMode} onModeChange={onEditorModeChange} />;
    if (editorMode === "rich") {
      return (
        <Suspense fallback={<div role="status" aria-label="Loading editor" className="h-full" />}>
          <FileTabRichEditor value={value} onChange={onChange} toolbarEnd={toggle} assets={assets} />
        </Suspense>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-11 shrink-0 items-center justify-end gap-2 border-b border-border px-3">{toggle}</div>
        <TextEditorScroller frameClassName="flex-1" className={cn("overflow-y-auto py-6", FILE_PAGE_MARGIN)}>{plain}</TextEditorScroller>
      </div>
    );
  }

  return (
    <TextEditorScroller frameClassName="h-full" className="overflow-y-auto px-4 py-4">
      {isCodeFile(fileName, mimeType) ? (
        <CodeEditor value={value} onChange={onChange} mimeType={mimeType} fileName={fileName} placeholder="Edit file..." className="w-full" />
      ) : (
        plain
      )}
    </TextEditorScroller>
  );
}

/** The scroller a text box editor sits in, opened at the reader's place. */
function TextEditorScroller({ frameClassName, className, children }: { frameClassName: string; className: string; children: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  useTextEditorAnchor(scrollerRef);
  return (
    <QuietScroller ref={scrollerRef} frameClassName={frameClassName} className={className} {...anchorScroller}>
      {children}
    </QuietScroller>
  );
}

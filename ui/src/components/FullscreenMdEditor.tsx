import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  MarkdownEditorRoot,
  MarkdownEditorContent,
  EditorToolbar,
} from "@/components/MarkdownEditor";
import { ActionButtons, AutoGrowTextarea, ModeToggle } from "@/components/md-editor-controls";
import { QuietScroller } from "@/components/QuietScroller";
import { FILE_PAGE_MARGIN } from "@/components/workspace/file-page-margin";
import { cn } from "@/lib/utils";
import "@/components/markdown/file-editor.css";

// ---------------------------------------------------------------------------
// Full-viewport markdown editor modal (portal)
// ---------------------------------------------------------------------------

interface FullscreenMdEditorProps {
  /** Used as React key to reset the editor when switching files. */
  fileName: string;
  value: string;
  onChange: (v: string) => void;
  onSave: () => void;
  onCancel: () => void;
  saving: boolean;
  saveError: string | null;
}

export function FullscreenMdEditor({
  fileName,
  value,
  onChange,
  onSave,
  onCancel,
  saving,
  saveError,
}: FullscreenMdEditorProps) {
  const [mode, setMode] = useState<"rich" | "markdown">("rich");

  // Lock body scroll
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "";
    };
  }, []);

  // Escape to close
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onCancel]);

  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col bg-background animate-in fade-in duration-150">
      {mode === "rich" ? (
        <MarkdownEditorRoot
          key={`${fileName}-rich`}
          value={value}
          onChange={onChange}
        >
          {/* Header bar */}
          <div className="shrink-0 h-12 border-b border-border bg-card flex items-center gap-2 px-4 scrollbar-hide overflow-x-auto">
            <EditorToolbar />
            <div className="flex-1" />
            <ModeToggle mode={mode} onModeChange={setMode} />
            <div className="w-px h-5 bg-border mx-1" />
            <ActionButtons
              saving={saving}
              saveError={saveError}
              onSave={onSave}
              onCancel={onCancel}
            />
          </div>

          {/* Editor area */}
          <QuietScroller frameClassName="flex-1" className="overflow-y-auto">
            <div className={cn("py-8", FILE_PAGE_MARGIN)}>
              <div className="bg-card border border-border rounded-xl shadow-sm">
                <div className="p-8">
                  <MarkdownEditorContent
                    className="prose prose-base dark:prose-invert md-file-editor max-w-none min-h-[60vh] focus:outline-none"
                    placeholder="Start writing..."
                  />
                </div>
              </div>
            </div>
          </QuietScroller>
        </MarkdownEditorRoot>
      ) : (
        <>
          {/* Header -- raw mode */}
          <div className="shrink-0 h-12 border-b border-border bg-card flex items-center gap-2 px-4">
            <div className="flex-1" />
            <ModeToggle mode={mode} onModeChange={setMode} />
            <div className="w-px h-5 bg-border mx-1" />
            <ActionButtons
              saving={saving}
              saveError={saveError}
              onSave={onSave}
              onCancel={onCancel}
            />
          </div>

          {/* Raw textarea */}
          <QuietScroller frameClassName="flex-1" className="overflow-y-auto">
            <div className={cn("py-8", FILE_PAGE_MARGIN)}>
              <div className="bg-card border border-border rounded-xl shadow-sm">
                <div className="p-8">
                  <AutoGrowTextarea
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    className="w-full bg-transparent text-sm text-foreground font-mono leading-relaxed resize-none focus:outline-none placeholder:text-muted-foreground"
                    placeholder="Write markdown..."
                    autoFocus
                  />
                </div>
              </div>
            </div>
          </QuietScroller>
        </>
      )}
    </div>,
    document.body,
  );
}

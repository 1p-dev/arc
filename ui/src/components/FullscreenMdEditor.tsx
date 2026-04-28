import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Code, Eye, Loader2, Save, X } from "lucide-react";
import {
  MarkdownEditorRoot,
  MarkdownEditorContent,
  EditorToolbar,
} from "@/components/MarkdownEditor";

// ---------------------------------------------------------------------------
// Auto-growing textarea (no scrollbar, grows with content)
// ---------------------------------------------------------------------------

export function AutoGrowTextarea(
  props: React.TextareaHTMLAttributes<HTMLTextAreaElement>,
) {
  const ref = useCallback((el: HTMLTextAreaElement | null) => {
    if (el) resize(el);
  }, []);

  // Setting height = "auto" momentarily collapses the textarea to one line.
  // While collapsed, the browser fires an automatic scroll-into-view on the
  // surrounding scroll container to keep the caret visible -- which jumps the
  // page so the caret lands at the bottom of the viewport on every keypress.
  // To prevent that, capture the scroll positions of every ancestor container
  // around the resize and restore them synchronously afterwards.
  const resize = (el: HTMLTextAreaElement) => {
    const ancestors: { node: HTMLElement; top: number; left: number }[] = [];
    let parent: HTMLElement | null = el.parentElement;
    while (parent) {
      if (parent.scrollHeight > parent.clientHeight || parent.scrollWidth > parent.clientWidth) {
        ancestors.push({ node: parent, top: parent.scrollTop, left: parent.scrollLeft });
      }
      parent = parent.parentElement;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
    for (const { node, top, left } of ancestors) {
      if (node.scrollTop !== top) node.scrollTop = top;
      if (node.scrollLeft !== left) node.scrollLeft = left;
    }
  };

  return (
    <textarea
      {...props}
      ref={ref}
      onInput={(e) => {
        resize(e.currentTarget);
        props.onInput?.(e);
      }}
      style={{ ...props.style, overflow: "hidden" }}
    />
  );
}

// ---------------------------------------------------------------------------
// Rich/Markdown mode toggle
// ---------------------------------------------------------------------------

const tabCls =
  "inline-flex items-center justify-center rounded-md h-8 px-2.5 text-xs font-medium transition-colors cursor-pointer";

export function ModeToggle({
  mode,
  onModeChange,
}: {
  mode: "rich" | "markdown";
  onModeChange: (m: "rich" | "markdown") => void;
}) {
  return (
    <div className="flex items-center rounded-lg bg-muted p-0.5 gap-0.5">
      <button
        type="button"
        className={`${tabCls} ${mode === "rich" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
        onClick={() => onModeChange("rich")}
        title="Rich editor"
      >
        <Eye className="w-3 h-3 mr-1" />
        Editor
      </button>
      <button
        type="button"
        className={`${tabCls} ${mode === "markdown" ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
        onClick={() => onModeChange("markdown")}
        title="Raw markdown"
      >
        <Code className="w-3 h-3 mr-1" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Save / Cancel action buttons
// ---------------------------------------------------------------------------

export function ActionButtons({
  saving,
  saveError,
  onSave,
  onCancel,
}: {
  saving: boolean;
  saveError: string | null;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      {saveError && (
        <span className="text-xs text-destructive">{saveError}</span>
      )}
      <button
        onClick={onCancel}
        disabled={saving}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground rounded-md border border-border bg-card hover:bg-muted transition-colors disabled:opacity-50 cursor-pointer"
      >
        <X className="w-3 h-3" /> Cancel
      </button>
      <button
        onClick={onSave}
        disabled={saving}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-primary-foreground bg-primary rounded-md hover:bg-primary/90 transition-colors disabled:opacity-50 cursor-pointer"
      >
        {saving ? (
          <Loader2 className="w-3 h-3 animate-spin" />
        ) : (
          <Save className="w-3 h-3" />
        )}
        Save
      </button>
    </>
  );
}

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
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-5xl mx-auto px-6 py-8">
              <div className="bg-card border border-border rounded-xl shadow-sm">
                <div className="p-8">
                  <MarkdownEditorContent
                    className="prose prose-base dark:prose-invert max-w-none min-h-[60vh] focus:outline-none"
                    placeholder="Start writing..."
                  />
                </div>
              </div>
            </div>
          </div>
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
          <div className="flex-1 overflow-y-auto">
            <div className="max-w-5xl mx-auto px-6 py-8">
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
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}

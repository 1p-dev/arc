import { useCallback } from "react";
import { Code, Eye, Loader2, Save, X } from "lucide-react";

/**
 * The controls a markdown editing surface puts around its editor: the textarea
 * for raw markdown, the rich/raw toggle and Save/Cancel. They live apart from
 * the editor itself so a surface can show them without loading it (#845):
 * the file tab (FilePreviewPane) is on every chat page, and its rich editor
 * (FileTabRichEditor) loads only when a markdown file is being edited.
 */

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
  "inline-flex items-center justify-center rounded-xl h-8 px-2.5 text-xs font-medium transition-colors cursor-pointer";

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
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-foreground rounded-xl border border-border bg-card hover:bg-muted transition-colors disabled:opacity-50 cursor-pointer"
      >
        <X className="w-3 h-3" /> Cancel
      </button>
      <button
        onClick={onSave}
        disabled={saving}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-primary-foreground bg-primary rounded-xl hover:bg-primary/90 transition-colors disabled:opacity-50 cursor-pointer"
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

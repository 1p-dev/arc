import { useEffect, useRef, type ReactNode } from "react";
import { Plate, PlateContent, usePlateEditor, useEditorRef, useEditorSelector, type PlateEditor } from "platejs/react";
import { toast } from "sonner";
import { Heading1, Heading2, Heading3, Bold, Italic, Underline, Strikethrough, Code, Quote, Minus, Pilcrow } from "lucide-react";
import { toggleList } from "@platejs/list";
import { cn } from "@/lib/utils";
import { MARKDOWN_EDITOR_PLUGINS } from "@/components/markdown/plugins";
import { firstValue, rememberNote, savedText, toggleTextBlocks } from "@/components/markdown/editor-io";
import type { Remembered } from "@/components/markdown/restore-source";

// -- Hook: a Plate editor that saves a Markdown text back as it was written -----

/**
 * A rich editor holding a Markdown text, and the save that writes it back: every block the person did not change as
 * it was written, the writer's text for the rest (#83). A change of `value` from outside (another note, another file)
 * loads the new text; the editor's own saves coming back are not reloaded. A save that cannot be written keeps the
 * last good text and says so once, rather than stopping silently.
 */
function useRoundTripEditor(value: string, onChange?: (markdown: string) => void) {
  const editor = usePlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    shouldNormalizeEditor: true,
    value: (created) => firstValue(created as PlateEditor, value) as never,
  }) as PlateEditor;
  // The text the parent holds: the one the editor was given, or the last one it saved.
  const known = useRef(value);
  const memory = useRef<Remembered | null | undefined>(undefined);
  if (memory.current === undefined) memory.current = rememberNote(editor, value);
  const warned = useRef(false);

  // The editor reference is stable across renders, so it is left out of the deps.
  useEffect(() => {
    if (value === known.current) return;
    known.current = value;
    editor.tf.setValue(firstValue(editor, value) as never);
    memory.current = rememberNote(editor, value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const save = () => {
    if (!onChange) return;
    let text: string;
    try {
      text = savedText(editor, memory.current ?? null);
    } catch (error) {
      console.error("markdown editor: a change could not be written as Markdown", error);
      if (!warned.current) {
        warned.current = true;
        toast.error("That change couldn't be saved, so the text stays as it was before it.");
      }
      return;
    }
    if (text === known.current) return;
    known.current = text;
    onChange(text);
  };

  return { editor, save };
}

// -- Simple editor (read-only or basic edit, no external toolbar) -------------

interface MarkdownEditorProps {
  value: string;
  readOnly?: boolean;
  onChange?: (markdown: string) => void;
  className?: string;
  placeholder?: string;
}

export function MarkdownEditor({ value, readOnly = true, onChange, className, placeholder }: MarkdownEditorProps) {
  const { editor, save } = useRoundTripEditor(value, onChange);
  return (
    <Plate editor={editor} readOnly={readOnly} onValueChange={save}>
      <PlateContent className={className} placeholder={placeholder} />
    </Plate>
  );
}

// -- Compound editor: wraps children in Plate context -------------------------
// Use this when you need the toolbar in a different DOM position to the editor.

interface MarkdownEditorRootProps {
  value: string;
  readOnly?: boolean;
  onChange?: (markdown: string) => void;
  /**
   * Focus the editor once it is drawn (the default). A fresh editor has no selection, so Slate puts the caret at the
   * start of the document and scrolls it into view: a surface that opens at the reader's place (the file tab) turns
   * this off and places the caret itself.
   */
  autoFocus?: boolean;
  children: ReactNode;
}

export function MarkdownEditorRoot({ value, readOnly = false, onChange, autoFocus = true, children }: MarkdownEditorRootProps) {
  const { editor, save } = useRoundTripEditor(value, onChange);

  useEffect(() => {
    if (!autoFocus) return;
    const t = setTimeout(() => editor.tf.focus({ edge: "end" }), 50);
    return () => clearTimeout(t);
  }, [editor, autoFocus]);

  return (
    <Plate editor={editor} readOnly={readOnly} onValueChange={save}>
      {children}
    </Plate>
  );
}

/**
 * The editable area. `id` and the `aria-*` names go on the element that takes the typing, so a screen reader names
 * the field and a `<label htmlFor>` points at it (a markdown card field: components/ui-cards/components/RichTextField.tsx).
 */
export function MarkdownEditorContent({
  className,
  placeholder,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": labelledBy,
  "aria-describedby": describedBy,
}: {
  className?: string;
  placeholder?: string;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  return (
    <PlateContent
      className={className}
      placeholder={placeholder}
      id={id}
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
    />
  );
}

// -- Toolbar ------------------------------------------------------------------

const btnBase = cn(
  "inline-flex items-center justify-center rounded-xl",
  "h-7 min-w-7 px-1 text-xs font-medium",
  "text-muted-foreground transition-colors",
  "hover:bg-muted hover:text-foreground",
  "disabled:pointer-events-none disabled:opacity-50",
);

export function ToolbarSep() {
  return (
    <div className="mx-1.5 self-stretch flex items-center">
      <div className="w-px h-4 bg-border" />
    </div>
  );
}

export function MarkButton({
  mark,
  children,
  title,
}: {
  mark: string;
  children: ReactNode;
  title: string;
}) {
  const editor = useEditorRef();
  const active = useEditorSelector(
    (editor) => {
      const marks = editor.api.marks();
      return marks ? !!marks[mark] : false;
    },
    [mark],
  );

  return (
    <button
      type="button"
      className={cn(btnBase, active && "bg-accent text-accent-foreground")}
      aria-pressed={active}
      onMouseDown={(e) => {
        e.preventDefault();
        editor.tf.toggleMark(mark);
      }}
      title={title}
    >
      {children}
    </button>
  );
}

/** A bulleted or numbered list, pressed while the block under the cursor is one; the same look as MarkButton. */
export function ListButton({ style, children, title }: { style: "disc" | "decimal"; children: ReactNode; title: string }) {
  const editor = useEditorRef();
  const active = useEditorSelector(
    (editor) => {
      const entry = editor.api.block();
      return (entry?.[0] as { listStyleType?: unknown } | undefined)?.listStyleType === style;
    },
    [style],
  );
  return (
    <button
      type="button"
      className={cn(btnBase, active && "bg-accent text-accent-foreground")}
      aria-pressed={active}
      onMouseDown={(e) => {
        e.preventDefault();
        toggleList(editor, { listStyleType: style });
      }}
      title={title}
    >
      {children}
    </button>
  );
}

export function BlockButton({
  type,
  children,
  title,
}: {
  type: string;
  children: ReactNode;
  title: string;
}) {
  const editor = useEditorRef();
  const active = useEditorSelector(
    (editor) =>
      editor.api.some({
        match: { type },
      }),
    [type],
  );

  return (
    <button
      type="button"
      className={cn(btnBase, active && "bg-accent text-accent-foreground")}
      onMouseDown={(e) => {
        e.preventDefault();
        toggleTextBlocks(editor, type);
      }}
      title={title}
    >
      {children}
    </button>
  );
}

export function EditorToolbar() {
  const editor = useEditorRef();

  return (
    <div className="flex items-center gap-0.5">
      <BlockButton type="p" title="Paragraph">
        <Pilcrow className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h1" title="Heading 1">
        <Heading1 className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h2" title="Heading 2">
        <Heading2 className="w-3.5 h-3.5" />
      </BlockButton>
      <BlockButton type="h3" title="Heading 3">
        <Heading3 className="w-3.5 h-3.5" />
      </BlockButton>

      <ToolbarSep />

      <MarkButton mark="bold" title="Bold (Ctrl+B)">
        <Bold className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="italic" title="Italic (Ctrl+I)">
        <Italic className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="underline" title="Underline (Ctrl+U)">
        <Underline className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="strikethrough" title="Strikethrough">
        <Strikethrough className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="code" title="Inline code">
        <Code className="w-3.5 h-3.5" />
      </MarkButton>

      <ToolbarSep />

      <BlockButton type="blockquote" title="Blockquote">
        <Quote className="w-3.5 h-3.5" />
      </BlockButton>
      <button
        type="button"
        className={btnBase}
        onMouseDown={(e) => {
          e.preventDefault();
          editor.tf.insertNodes({
            type: "hr",
            children: [{ text: "" }],
          });
        }}
        title="Horizontal rule"
      >
        <Minus className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

/**
 * The editor a `markdown` TextField draws: the app's rich Markdown editor (Plate) with a small toolbar of marks and
 * lists, so the person edits formatted text while the value stays Markdown. It loads as its own chunk through
 * `TextField`'s lazy import, never in the cards chunk: the editor is about 1.7 MB before minification.
 *
 * Underline is saved as `<u>text</u>`, since Markdown has none (components/markdown/underline.ts).
 */
import { Bold, Italic, List, ListOrdered, Strikethrough, Underline } from "lucide-react";
import { toggleList } from "@platejs/list";
import { useEditorRef } from "platejs/react";
import { MarkButton, MarkdownEditorContent, MarkdownEditorRoot } from "@/components/MarkdownEditor";
import { cn } from "@/lib/utils";

export interface RichTextFieldProps {
  id: string;
  value: string;
  disabled?: boolean;
  placeholder?: string;
  describedBy?: string;
  label?: string;
  onChange: (markdown: string) => void;
}

function ListButton({ style, title, children }: { style: "disc" | "decimal"; title: string; children: React.ReactNode }) {
  const editor = useEditorRef();
  return (
    <button
      type="button"
      className="inline-flex h-7 min-w-7 items-center justify-center rounded-xl px-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      onMouseDown={(event) => {
        event.preventDefault();
        toggleList(editor, { listStyleType: style });
      }}
      title={title}
    >
      {children}
    </button>
  );
}

export default function RichTextField({ id, value, disabled, placeholder, describedBy, label, onChange }: RichTextFieldProps) {
  return (
    <div className={cn("uc-input uc-richtext", disabled && "opacity-50")} data-view="RichTextField">
      <MarkdownEditorRoot value={value} readOnly={disabled} onChange={onChange} autoFocus={false}>
        {disabled ? null : (
          <div className="uc-richtext-toolbar flex items-center gap-0.5" role="toolbar" aria-label="Formatting">
            <MarkButton mark="bold" title="Bold (Ctrl+B)">
              <Bold className="h-3.5 w-3.5" />
            </MarkButton>
            <MarkButton mark="italic" title="Italic (Ctrl+I)">
              <Italic className="h-3.5 w-3.5" />
            </MarkButton>
            <MarkButton mark="underline" title="Underline (Ctrl+U)">
              <Underline className="h-3.5 w-3.5" />
            </MarkButton>
            <MarkButton mark="strikethrough" title="Strikethrough">
              <Strikethrough className="h-3.5 w-3.5" />
            </MarkButton>
            <ListButton style="disc" title="Bulleted list">
              <List className="h-3.5 w-3.5" />
            </ListButton>
            <ListButton style="decimal" title="Numbered list">
              <ListOrdered className="h-3.5 w-3.5" />
            </ListButton>
          </div>
        )}
        <div id={id} aria-describedby={describedBy} aria-label={label}>
          <MarkdownEditorContent className="uc-richtext-content prose prose-sm dark:prose-invert max-w-none" placeholder={placeholder} />
        </div>
      </MarkdownEditorRoot>
    </div>
  );
}

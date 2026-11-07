/**
 * The editor a `markdown` TextField draws: the app's rich Markdown editor (Plate) with a small toolbar of marks and
 * lists, so the person edits formatted text while the value stays Markdown. It loads as its own chunk through
 * `TextField`'s lazy import, never in the cards chunk: the editor is about 1.7 MB before minification.
 *
 * Underline is saved as `<u>text</u>`, since Markdown has none (components/markdown/underline.ts).
 */
import { Bold, Italic, List, ListOrdered, Strikethrough, Underline } from "lucide-react";
import { useEffect } from "react";
import { ListButton, MarkButton, MarkdownEditorContent, MarkdownEditorRoot } from "@/components/MarkdownEditor";

export interface RichTextFieldProps {
  id: string;
  value: string;
  disabled?: boolean;
  placeholder?: string;
  describedBy?: string;
  /** The id of the field's own label (TextField's), which names the editable area. */
  labelledBy?: string;
  label?: string;
  onChange: (markdown: string) => void;
}

export default function RichTextField({ id, value, disabled, placeholder, describedBy, labelledBy, label, onChange }: RichTextFieldProps) {
  // A label's click moves focus into a form control, never into an editable div: do it here, for the field's label
  // (by its id) and any `<label for>` that points at the editor.
  useEffect(() => {
    const labels = new Set<HTMLElement>(document.querySelectorAll<HTMLLabelElement>(`label[for="${CSS.escape(id)}"]`));
    const own = labelledBy ? document.getElementById(labelledBy) : null;
    if (own) labels.add(own);
    const focus = () => document.getElementById(id)?.focus();
    labels.forEach((node) => node.addEventListener("click", focus));
    return () => labels.forEach((node) => node.removeEventListener("click", focus));
  }, [id, labelledBy]);
  return (
    <div className="uc-input uc-richtext" data-view="RichTextField" data-readonly={disabled ? "" : undefined}>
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
        <MarkdownEditorContent
          className="uc-richtext-content prose prose-sm dark:prose-invert max-w-none"
          placeholder={placeholder}
          id={id}
          aria-labelledby={labelledBy}
          aria-label={labelledBy ? undefined : label}
          aria-describedby={describedBy}
        />
      </MarkdownEditorRoot>
    </div>
  );
}

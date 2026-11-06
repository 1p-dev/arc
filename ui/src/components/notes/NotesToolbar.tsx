import { Bold, Italic, Strikethrough, Underline } from "lucide-react";
import { MarkButton } from "@/components/MarkdownEditor";

// Minimal toolbar for notes -- four text marks, nothing else. Underline is saved as `<u>text</u>`, as Markdown has none.
export function NotesToolbar() {
  return (
    <div className="flex items-center gap-0.5">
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
    </div>
  );
}

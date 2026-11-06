import { Bold, Italic, Strikethrough } from "lucide-react";
import { MarkButton } from "@/components/MarkdownEditor";

// Minimal toolbar for notes -- three text marks, nothing else. No underline: Markdown has none (#83).
export function NotesToolbar() {
  return (
    <div className="flex items-center gap-0.5">
      <MarkButton mark="bold" title="Bold (Ctrl+B)">
        <Bold className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="italic" title="Italic (Ctrl+I)">
        <Italic className="w-3.5 h-3.5" />
      </MarkButton>
      <MarkButton mark="strikethrough" title="Strikethrough">
        <Strikethrough className="w-3.5 h-3.5" />
      </MarkButton>
    </div>
  );
}

import { type ReactNode } from "react";
import { useEditorRef } from "platejs/react";
import { QuietScroller } from "@/components/QuietScroller";
import { cn } from "@/lib/utils";

interface EditorBodyProps {
  /** The body's place in the note: its height, or how it fills what is left. */
  className?: string;
  children: ReactNode;
}

/** Scroll container around the Plate editor that forwards clicks on its
 *  empty padding/margin to the editor's contenteditable. Without this, when
 *  the note is empty (only the placeholder line) clicking on whitespace
 *  doesn't focus the editor — the user has to click squarely on the
 *  placeholder, which feels broken. */
export function EditorBody({ className, children }: EditorBodyProps) {
  const editor = useEditorRef();
  return (
    <QuietScroller
      // `isolate` keeps the bar under a sticker's resize handle, which lies over the body's corner.
      frameClassName={cn("isolate flex-1", className)}
      className="cursor-text overflow-y-auto"
      onMouseDown={(e) => {
        const target = e.target as HTMLElement;
        // Only intervene when the click landed outside the editable surface
        // (e.g. on padding around the editor). Clicks INSIDE contenteditable
        // are handled natively by Slate.
        if (!target.closest("[contenteditable=\"true\"]")) {
          e.preventDefault();
          editor.tf.focus({ edge: "end" });
        }
      }}
    >
      {children}
    </QuietScroller>
  );
}

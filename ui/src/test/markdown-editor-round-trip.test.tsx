/** @vitest-environment jsdom */
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { createPlateEditor, useEditorRef, type PlateEditor } from "platejs/react";
import { EditorToolbar, MarkdownEditorContent, MarkdownEditorRoot } from "@/components/MarkdownEditor";
import { NotesToolbar } from "@/components/notes/NotesToolbar";
import { MARKDOWN_EDITOR_PLUGINS } from "@/components/markdown/plugins";
import { firstValue, rememberNote, savedText } from "@/components/markdown/editor-io";

// #83: the rich Markdown editor (notes, the file tab's visual mode, a card's markdown field) must never lose what the
// person wrote: an underline stopped every later save without a word, and a reference link vanished on save. The
// round trip itself is pinned in components/markdown/round-trip.test.ts.

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));
vi.spyOn(console, "error").mockImplementation(() => undefined);

function open(body: string) {
  const editor = createPlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    shouldNormalizeEditor: true,
    value: (created) => firstValue(created as PlateEditor, body) as never,
  }) as PlateEditor;
  const memory = rememberNote(editor, body);
  return { editor, save: () => savedText(editor, memory) };
}

describe("the rich Markdown editor's round trip (#83)", () => {
  it("has no underline, by button or by Ctrl+U, which Markdown cannot write", () => {
    expect(MARKDOWN_EDITOR_PLUGINS.map((plugin) => plugin.key)).not.toContain("underline");
    const { getAllByRole } = render(
      <MarkdownEditorRoot value={"Hi\n"} autoFocus={false}>
        <EditorToolbar />
        <NotesToolbar />
      </MarkdownEditorRoot>,
    );
    const titles = getAllByRole("button").map((button) => button.getAttribute("title") ?? "");
    expect(titles).toContain("Bold (Ctrl+B)");
    expect(titles.filter((title) => /underline/i.test(title))).toEqual([]);
  });

  it("keeps a reference link and its definition when the text around it changes", () => {
    const md = "See [the docs][1] for more.\n\n[1]: https://example.com/docs\n";
    const { editor, save } = open(md);
    expect(save()).toBe(md);
    editor.tf.insertNodes({ type: "p", children: [{ text: "After" }] } as never, { at: [editor.children.length] });
    expect(save()).toBe(`${md}\nAfter\n`);
  });

  it("saves a change as the parent's new text, and only a change", async () => {
    const onChange = vi.fn();
    function Typist() {
      const editor = useEditorRef();
      useEffect(() => {
        editor.tf.insertNodes({ type: "p", children: [{ text: "Typed" }] } as never, { at: [1] });
      }, [editor]);
      return null;
    }
    render(
      <MarkdownEditorRoot value={"See [the docs][1].\n\n[1]: https://example.com\n"} onChange={onChange} autoFocus={false}>
        <Typist />
        <MarkdownEditorContent />
      </MarkdownEditorRoot>,
    );
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange).toHaveBeenLastCalledWith("See [the docs][1].\n\nTyped\n\n[1]: https://example.com\n");
  });

  it("says once that a change could not be saved, and keeps the last good text, rather than stopping silently", async () => {
    const onChange = vi.fn();
    function Typist() {
      const editor = useEditorRef();
      useEffect(() => {
        // An underline mark is what the writer cannot write: it threw on every save after one (#83).
        editor.tf.insertNodes({ type: "p", children: [{ text: "x", underline: true }] } as never, { at: [editor.children.length] });
        setTimeout(() => editor.tf.insertNodes({ type: "p", children: [{ text: "y" }] } as never, { at: [editor.children.length] }), 0);
      }, [editor]);
      return null;
    }
    render(
      <MarkdownEditorRoot value={"Kept\n"} onChange={onChange} autoFocus={false}>
        <Typist />
        <MarkdownEditorContent />
      </MarkdownEditorRoot>,
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});

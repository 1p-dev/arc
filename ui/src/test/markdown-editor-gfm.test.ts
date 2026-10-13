/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { createPlateEditor } from "platejs/react";
import { MarkdownPlugin } from "@platejs/markdown";
import { MARKDOWN_EDITOR_PLUGINS } from "@/components/MarkdownEditor";

// The rich Markdown editor (the file tab's visual mode, the notes) shows what
// the file holds and saves it back without loss (operator, 2026-10-13: "the
// main view doesn't seem to show tables").

function roundTrip(markdown: string) {
  const editor = createPlateEditor({ plugins: MARKDOWN_EDITOR_PLUGINS });
  const value = editor.getApi(MarkdownPlugin).markdown.deserialize(markdown);
  editor.tf.setValue(value);
  return { value, out: editor.getApi(MarkdownPlugin).markdown.serialize() };
}

describe("the rich Markdown editor", () => {
  it("shows a table as a table and saves it back as one", () => {
    const md = "| Name | Size |\n| --- | --- |\n| a.md | 10 |\n| b.md | 20 |\n";
    const { value, out } = roundTrip(md);
    expect(value.map((n) => n.type)).toContain("table");
    expect(out).toMatch(/\|\s*Name\s*\|\s*Size\s*\|/);
    expect(out).toMatch(/\|\s*a\.md\s*\|\s*10\s*\|/);
    expect(out).toMatch(/\|\s*-+\s*\|\s*-+\s*\|/);
  });

  it("keeps task lists, strikethrough and links", () => {
    const md = "- [ ] todo\n- [x] done\n\n~~gone~~ and [a link](https://example.com)\n";
    const { out } = roundTrip(md);
    expect(out).toContain("[ ] todo");
    expect(out).toContain("[x] done");
    expect(out).toContain("~~gone~~");
    expect(out).toContain("[a link](https://example.com)");
  });

  it("keeps an image as written, with and without a title", () => {
    const { out } = roundTrip("Before\n\n![chart](images/chart.png)\n\nAfter\n");
    expect(out).toBe("Before\n\n![chart](images/chart.png)\n\nAfter\n");
    expect(roundTrip('![a](https://example.com/a.png "Shown on hover")\n').out).toBe('![a](https://example.com/a.png "Shown on hover")\n');
  });
});

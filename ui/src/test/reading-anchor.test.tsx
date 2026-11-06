/** @vitest-environment jsdom */
import { render } from "@testing-library/react";
import { createPlateEditor } from "platejs/react";
import { MarkdownPlugin } from "@platejs/markdown";
import { describe, expect, it } from "vitest";
import { MARKDOWN_EDITOR_PLUGINS } from "@/components/markdown/plugins";
import { plateGroups, plateOffsetOf, platePointAt } from "@/components/right-panel/plate-reading-anchor";
import FileViewer from "@/components/workspace/FileViewer";
import { anchorAtTop, caretFor, scrollTopFor, type Segment } from "@/lib/reading-anchor/geometry";
import { inkBefore, inkOf, sourceIndexOfInk } from "@/lib/reading-anchor/ink";
import { lfOffsets, lfText, lineRanges } from "@/lib/reading-anchor/source-text";

// The rules that keep a reader's place when a file tab swaps its reading view for an editor and back (operator,
// 2026-10-19). Real layout is the browser's; these pin the arithmetic and the mapping between views, which jsdom can
// run without one.

/** Ten blocks of ten characters each, laid out from `padding` down, each `height` tall with `gap` between. */
function layout(padding: number, height: number, gap: number): Segment[] {
  return Array.from({ length: 10 }, (_, i) => {
    const top = padding + i * (height + gap);
    return { start: i * 12, end: i * 12 + 10, top, bottom: top + height };
  });
}

describe("a place passes between views laid out differently", () => {
  const reading = layout(16, 20, 8);
  const editor = layout(24, 30, 0);

  it("puts the text that was at the top of one view at the top of the other", () => {
    // Half way through the fifth block of the reading view.
    const place = anchorAtTop(reading, reading[4].top + 10, null);
    expect(place?.offset).toBe(4 * 12 + 5);
    const scrollTop = scrollTopFor(editor, place!, 10_000);
    expect(scrollTop).toBe(editor[4].top + 15);
  });

  it("keeps a block that started below the top of the view the same distance down", () => {
    const place = anchorAtTop(reading, reading[4].top - 6, null);
    expect(place).toEqual({ offset: 4 * 12, y: 6, caret: null });
    expect(scrollTopFor(editor, place!, 10_000)).toBe(editor[4].top - 6);
  });

  it("leaves a view at the very top at the top, whatever the margins above the first block", () => {
    const place = anchorAtTop(reading, 0, null);
    expect(scrollTopFor(editor, place!, 10_000)).toBe(0);
  });

  it("never scrolls past the end", () => {
    const place = anchorAtTop(reading, reading[9].top, null);
    expect(scrollTopFor(editor, place!, 100)).toBe(100);
  });

  it("puts the caret on the first block in full view, or a third of the way down when one block fills the view", () => {
    expect(caretFor(editor, null, editor[3].top + 5, 100)).toBe(editor[4].start);
    const tall: Segment[] = [{ start: 0, end: 900, top: 0, bottom: 3000 }];
    expect(caretFor(tall, null, 1500, 300)).toBe(Math.round((1600 / 3000) * 900));
    expect(caretFor(editor, { offset: 0, y: 0, caret: 33 }, 0, 100)).toBe(33);
  });
});

describe("offsets are counted on the text as a text box holds it", () => {
  it("counts a CR LF as one character, as a text box hands it back", () => {
    const file = "one\r\ntwo\r\nthree";
    const toLf = lfOffsets(file);
    expect(toLf(file.indexOf("three"))).toBe(lfText(file).indexOf("three"));
    expect(lineRanges(file)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 13 },
    ]);
  });

  it("tags rendered Markdown blocks with where their text is, after frontmatter and CR LF", () => {
    const file = "---\r\ntitle: Notes\r\n---\r\n# Heading\r\n\r\nSome **bold** text.\r\n";
    const lf = lfText(file);
    const { container } = render(<FileViewer content={file} mimeType="text/markdown" fileName="notes.md" />);
    const tagged = Array.from(container.querySelectorAll("[data-source-start]")).map((el) => [
      el.tagName,
      lf.slice(Number(el.getAttribute("data-source-start")), Number(el.getAttribute("data-source-end"))),
    ]);
    expect(tagged).toEqual([
      ["DIV", "---\ntitle: Notes\n---\n"],
      ["H1", "# Heading"],
      ["P", "Some **bold** text."],
    ]);
  });
});

describe("a double-clicked character is found in the Markdown it was drawn from", () => {
  it("skips the markup around and between the visible text", () => {
    const source = "See [the docs](./docs.md) and **bold** words.";
    const ink = inkOf("See the docs and bold words.");
    const k = inkOf("See the docs and bold ").length;
    expect(source.slice(sourceIndexOfInk(source, ink, k))).toBe("words.");
    expect(inkBefore(source, ink, source.indexOf("words."))).toBe(k);
  });
});

describe("the rich editor's blocks are mapped to the Markdown blocks they came from", () => {
  const markdown = "# Title\n\n- one\n- two\n- three\n\nA closing paragraph.\n";

  function editorFor(md: string) {
    const editor = createPlateEditor({ plugins: MARKDOWN_EDITOR_PLUGINS });
    editor.tf.setValue(editor.getApi(MarkdownPlugin).markdown.deserialize(md));
    return editor;
  }

  it("gives a list one run of editor blocks, one per item", () => {
    const editor = editorFor(markdown);
    const groups = plateGroups(editor, markdown);
    expect(groups.map(({ first, last }) => [first, last])).toEqual([
      [0, 0],
      [1, 3],
      [4, 4],
    ]);
    expect(markdown.slice(groups[1].start, groups[1].end)).toBe("- one\n- two\n- three");
  });

  it("finds the editor point for a place in the Markdown, and the place again from the point", () => {
    const editor = editorFor(markdown);
    const groups = plateGroups(editor, markdown);
    const offset = markdown.indexOf("two");
    const point = platePointAt(editor, groups, markdown, offset);
    expect(point).toEqual({ path: [2, 0], offset: 0 });
    expect(plateOffsetOf(editor, groups, markdown, point!)).toBe(offset);
  });
});

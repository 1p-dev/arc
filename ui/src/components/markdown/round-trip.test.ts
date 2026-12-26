/** @vitest-environment jsdom */
import { createPlateEditor, type PlateEditor } from "platejs/react";
import { describe, expect, it } from "vitest";
import { firstValue, rememberNote, savedText, toggleTextBlocks, writeMarkdown } from "./editor-io";
import { MARKDOWN_EDITOR_PLUGINS } from "./plugins";
import { alignBlocks } from "./restore-source";

// Ported with the round trip from Fold Enterprise's copy of this editor (#83). Fold's test of a Windows note's line
// endings is left there: Fold strips and restores carriage returns around the editor, and Player One saves such a
// text as the writer gives it (rememberNote is null for it, pinned below).

/** An editor holding a body as the page's editor holds it, and its memory of the body. */
function open(body: string) {
  const editor = createPlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    shouldNormalizeEditor: true,
    value: (created) => firstValue(created as PlateEditor, body) as never,
  }) as PlateEditor;
  const memory = rememberNote(editor, body);
  if (!memory) throw new Error("the editor could not hold the note");
  return { editor, save: () => savedText(editor, memory) };
}

/** Adds a paragraph at the end, the smallest real change. */
function append(editor: PlateEditor, text: string) {
  editor.tf.insertNodes({ type: "p", children: [{ text }] } as never, { at: [editor.children.length] });
}

/** Types at the end of one top-level block. */
function typeInBlock(editor: PlateEditor, index: number, text: string) {
  const end = editor.api.end([index]);
  if (!end) throw new Error("no such block");
  editor.tf.select(end);
  editor.tf.insertText(text);
}

const NOTE = [
  "Setext heading",
  "==============",
  "",
  "__strong__ and _em_ and *other em*, a [[wikilink]], [[note#heading|an alias]], ![[embed.png]] and #a/tag.",
  "",
  "* star bullets",
  "* stay stars",
  "    * nested with four spaces",
  "",
  "> [!note] A callout",
  "> with a second line",
  "",
  "| Left | Middle | Right |",
  "|:-----|:------:|------:|",
  "| a    |   b    |     c |",
  "",
  "---",
  "",
  "    indented code",
  "",
  "Text with <kbd>inline HTML</kbd>, a [reference][r], a footnote[^1] and an autolink https://example.com/x.",
  "",
  "<div class=\"x\">",
  "a block of HTML",
  "</div>",
  "",
  "<!-- a comment -->",
  "",
  "1. Step one:",
  "",
  "   ```bash",
  "   run this",
  "   ```",
  "2. Step two",
  "",
  "> A quote",
  ">",
  "> - holding a list",
  "",
  "![a picture](https://example.com/a.png \"its title\")",
  "",
  "Hard break here  ",
  "and on.   Three spaces stay.",
  "",
  "",
  "",
  "After extra blank lines.",
  "",
  "[r]: https://example.com \"a title\"",
  "[^1]: The footnote.",
  "",
].join("\n");

describe("the round trip through the rich editor", () => {
  it("gives back a note nobody changed byte for byte, whatever it holds", () => {
    const samples = [NOTE, "", "No final newline", "\n\nLeading blank lines\n", "Two final newlines\n\n", "- a\n\n- loose\n\n* other list\n"];
    for (const body of samples) expect(open(body).save()).toBe(body);
  });

  it("keeps every block the person did not touch as it was written when one other changes", () => {
    const { editor, save } = open(NOTE);
    append(editor, "A new closing paragraph.");
    expect(save()).toBe(`${NOTE.trimEnd()}\n\nA new closing paragraph.\n`);
  });

  it("rewrites only the block that changed, with the spacing around it kept", () => {
    const body = "First   stays  *as* __written__\n\n\n\n__Second__ is edited\n\nThird   stays\n";
    const { editor, save } = open(body);
    typeInBlock(editor, 1, " now");
    expect(save()).toBe("First   stays  *as* __written__\n\n**Second** is edited now\n\nThird   stays\n");
  });

  it("keeps a note's own ending, with or without a final newline", () => {
    const bare = open("One\n\nTwo");
    typeInBlock(bare.editor, 0, " changed");
    expect(bare.save()).toBe("One changed\n\nTwo");
    const newline = open("One\n\nTwo\n");
    typeInBlock(newline.editor, 1, " changed");
    expect(newline.save()).toBe("One\n\nTwo changed\n");
  });

  it("gives back the original when a change is undone by hand", () => {
    const body = "__Keep__ my   spacing\n";
    const { editor, save } = open(body);
    typeInBlock(editor, 0, "x");
    expect(save()).not.toBe(body);
    editor.tf.deleteBackward("character");
    expect(save()).toBe(body);
  });

  it("writes wikilinks, embeds and tags as they are in a block it rewrites", () => {
    const { editor, save } = open("See [[a note]] and [[b#c|d]] and ![[e.png]] #tag #deep/tag\n");
    typeInBlock(editor, 0, " more");
    expect(save()).toBe("See [[a note]] and [[b#c|d]] and ![[e.png]] #tag #deep/tag more\n");
  });

  it("writes a tag at the start of a line as a tag, and a heading stays a heading", () => {
    const { editor, save } = open("#tag first\n\n# Heading\n");
    typeInBlock(editor, 0, " more");
    typeInBlock(editor, 1, " more");
    expect(save()).toBe("#tag first more\n\n# Heading more\n");
  });

  it("still escapes what would change a note's meaning", () => {
    const { editor, save } = open("plain\n");
    typeInBlock(editor, 0, " *not emphasis* and [not a link](x)");
    expect(save()).toBe("plain \\*not emphasis\\* and \\[not a link]\\(x)\n");
  });

  it("keeps a callout's marker in a quote it rewrites", () => {
    const { editor, save } = open("> [!warning]- Mind\n> the step\n");
    typeInBlock(editor, 0, " down");
    expect(save()).toBe("> [!warning]- Mind\n> the step down\n");
  });

  it("keeps a table's alignment when it rewrites the table", () => {
    const { editor, save } = open("| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n");
    const cell = editor.api.end([0, 1, 0]);
    if (!cell) throw new Error("no cell");
    editor.tf.select(cell);
    editor.tf.insertText("x");
    expect(save()).toMatch(/\| :-+ \| :-+: \| -+: \|/);
    expect(save()).toContain("1x");
  });

  it("holds HTML, references, footnotes and structured blocks whole, as raw pieces", () => {
    // The empty paragraph after each is the room for the caret.
    const raw = (body: string) => open(body).editor.children.map((node) => String(node.type));
    expect(raw("<div>x</div>\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("[r]: https://example.com\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("[^1]: note\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("> quote\n>\n> - list\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("> outer\n>> inner\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("1. item\n\n   ```\n   code\n   ```\n")).toEqual(["md_raw_block", "p"]);
    expect(raw("- item\n\n  second paragraph\n")).toEqual(["md_raw_block", "p"]);
    // Inline, a raw piece sits in its paragraph.
    const { editor } = open("a <b>c</b> [d][r] e[^1]\n\n[r]: https://x.org\n[^1]: f\n");
    const paragraph = editor.children[0] as unknown as { children: { type?: string; source?: string }[] };
    expect(paragraph.children.filter((child) => child.type === "md_raw_inline").map((child) => child.source)).toEqual(["<b>", "</b>", "[d][r]", "[^1]"]);
  });

  it("keeps raw pieces byte for byte when the paragraph around them changes", () => {
    const { editor, save } = open("a <b>bold</b> [d][r] e[^1]\n\n[r]: https://x.org\n[^1]: f\n");
    typeInBlock(editor, 0, " more");
    expect(save()).toBe("a <b>bold</b> [d][r] e[^1] more\n\n[r]: https://x.org\n[^1]: f\n");
  });

  it("drops nothing from a reference-link note: Player One's Plate setup read it as empty", () => {
    const body = "[ref link][r]\n\n[r]: https://example.com\n";
    const { editor, save } = open(body);
    expect(editor.children.map((node) => node.type)).toEqual(["p", "md_raw_block", "p"]);
    append(editor, "More");
    expect(save()).toBe("[ref link][r]\n\n[r]: https://example.com\n\nMore\n");
  });

  it("never writes Plate's zero-width space after a link", () => {
    const { editor, save } = open("[a](https://x.org)\n");
    typeInBlock(editor, 0, "");
    append(editor, "b");
    expect(save()).not.toContain("\u200B");
    expect(writeMarkdown(editor)).not.toContain("\u200B");
  });

  it("never spells a space at a line's edge as &#x20;: an unfinished line ends in a space", () => {
    const { editor, save } = open("One\n\nTwo\n");
    typeInBlock(editor, 0, " ");
    expect(save()).toBe("One\n\nTwo\n");
    typeInBlock(editor, 1, " more ");
    expect(save()).toBe("One\n\nTwo more\n");
    const spaced = open("# Head\n\n- item\n");
    typeInBlock(spaced.editor, 0, " x ");
    typeInBlock(spaced.editor, 1, " y ");
    expect(spaced.save()).toBe("# Head x\n\n- item y\n");
    expect(spaced.save()).not.toContain("&#");
  });

  it("keeps a space between words and around a mark", () => {
    const { editor, save } = open("One **two** three\n");
    typeInBlock(editor, 0, " four");
    expect(save()).toBe("One **two** three four\n");
  });

  it("gives the caret somewhere to go after a block it cannot type in, and writes nothing for it", () => {
    const samples = ["```\ncode\n```\n", "| a |\n| - |\n| b |\n", "<div>x</div>\n", "[^1]: note\n", "---\n"];
    for (const body of samples) {
      const { editor, save } = open(body);
      const last = editor.children.length - 1;
      expect(editor.children[last]?.type, body).toBe("p");
      expect(save(), body).toBe(body);
      typeInBlock(editor, last, "After");
      expect(save(), body).toBe(`${body.trimEnd()}\n\nAfter\n`);
    }
  });

  it("puts one blank line between new blocks, however many empty lines the person left", () => {
    const { editor, save } = open("");
    typeInBlock(editor, 0, "One");
    editor.tf.insertNodes({ type: "p", children: [{ text: "" }] } as never, { at: [1] });
    editor.tf.insertNodes({ type: "p", children: [{ text: "" }] } as never, { at: [2] });
    editor.tf.insertNodes({ type: "p", children: [{ text: "Two" }] } as never, { at: [3] });
    expect(save()).toBe("One\n\nTwo\n");
  });

  it("leaves a note with mixed line endings to the Markdown view: a carriage return would sit in the editor's text", () => {
    const body = "a\r\nb\nc\n";
    const editor = createPlateEditor({ plugins: MARKDOWN_EDITOR_PLUGINS, value: (created) => firstValue(created as PlateEditor, body) as never }) as PlateEditor;
    expect(rememberNote(editor, body)).toBeNull();
  });

  it("counts its way past tabs and wide characters without slipping a byte", () => {
    const body = "\tindented\twith\ttabs\n\n漢字 🌱 *keep*   this\n\n| a\t| b |\n|---|---|\n| 🌱 | c |\n\nLast\n";
    const { editor, save } = open(body);
    typeInBlock(editor, editor.children.length - 1, " edited");
    expect(save()).toBe(body.replace("Last\n", "Last edited\n"));
  });

  // Each of these lost or changed text before a block had to prove itself to enter the editor.
  it("keeps a linked picture, on its own line, beside text, or in a list", () => {
    const alone = open("[![badge](b.png)](https://x.org)\n\nLast\n");
    typeInBlock(alone.editor, 1, "Z");
    expect(alone.save()).toBe("[![badge](b.png)](https://x.org)\n\nLastZ\n");
    const beside = open("[![b](b.png)](https://x.org) tail\n");
    typeInBlock(beside.editor, 0, "Z");
    expect(beside.save()).toBe("[![b](b.png)](https://x.org) tailZ\n");
    const item = open("- [![a](b.png)](https://x.org) item\n");
    typeInBlock(item.editor, 0, "Z");
    expect(item.save()).toBe("- [![a](b.png)](https://x.org) itemZ\n");
  });

  it("keeps a picture beside text in its paragraph, with its neighbours as written", () => {
    const { editor, save } = open("text ![x](y.png) more\n\nNext   here\n");
    typeInBlock(editor, 0, "Z");
    expect(save()).toBe("text ![x](y.png) moreZ\n\nNext   here\n");
    const other = open("![a](a.png) more\n\n- a\n\n* b\n\nEnd\n");
    typeInBlock(other.editor, 0, "Z");
    expect(other.save()).toBe("![a](a.png) moreZ\n\n- a\n\n* b\n\nEnd\n");
  });

  it("keeps links, inline HTML, footnotes and pictures in a table's cells when another cell changes", () => {
    const body = "| see [a](https://x.org) here | **x** <b>y</b> |\n| - | - |\n| n[^1] | ![p](q.png) |\n| one | two |\n\n[^1]: note\n";
    const { editor, save } = open(body);
    const end = editor.api.end([0, 2, 0]);
    if (!end) throw new Error("no cell");
    editor.tf.select(end);
    editor.tf.insertText("Z");
    const saved = save();
    for (const kept of ["see [a](https://x.org) here", "**x** <b>y</b>", "n[^1]", "![p](q.png)", "oneZ", "[^1]: note"]) expect(saved, kept).toContain(kept);
    expect(saved).not.toContain("<br/>");
  });

  it("keeps a line break straight after a mark or a link, and shows it", () => {
    const { editor, save } = open("x **a**\ny\n");
    expect(JSON.stringify(editor.children[0])).toContain("\\ny");
    typeInBlock(editor, 0, "Z");
    expect(save()).toBe("x **a**\nyZ\n");
    const link = open("[a](https://x.org)\nb\n");
    typeInBlock(link.editor, 0, "Z");
    expect(link.save()).toBe("[a](https://x.org)\nbZ\n");
  });

  it("keeps a quote of several paragraphs as written when another block changes", () => {
    const body = "> [!note] T\n>\n> Body\n\nAfter\n";
    const { editor, save } = open(body);
    typeInBlock(editor, 1, "Z");
    expect(save()).toBe("> [!note] T\n>\n> Body\n\nAfterZ\n");
  });

  it("keeps an aliased wikilink's pipe escaped in a table, or the cell would end there", () => {
    const { editor, save } = open("| [[a\\|b]] | c |\n| - | - |\n| d | e |\n");
    const end = editor.api.end([0, 1, 0]);
    if (!end) throw new Error("no cell");
    editor.tf.select(end);
    editor.tf.insertText("Z");
    expect(save()).toContain("[[a\\|b]]");
    expect(save()).toContain("dZ");
    expect(save()).toContain("c");
  });

  it("takes whole, as written, whatever its writer would change: list numbers, mixed lists, a code block's title, odd nesting", () => {
    const samples = ["3. a\n4. b\n", "- a\n- [ ] b\n- c\n", "1. [ ] a\n", "- - a\n", '```js title="x"\ncode\n```\n', "- a\n\n* b\n"];
    for (const body of samples) {
      const { editor, save } = open(body);
      expect(save(), body).toBe(body);
      append(editor, "Next");
      expect(save(), body).toBe(`${body.trimEnd()}\n\nNext\n`);
    }
  });

  it("keeps a link's title when the text around it changes", () => {
    const { editor, save } = open('Before [a](https://x.org "the title") after\n');
    typeInBlock(editor, 0, "Z");
    expect(save()).toBe('Before [a](https://x.org "the title") afterZ\n');
  });

  it("never turns what it holds as written into a heading or a quote", () => {
    const { editor, save } = open("Intro\n\n<div>x</div>\n\n[r]: https://x.org\n\n---\n\n![p](q.png)\n\nOutro [d][r]\n");
    editor.tf.select([]);
    toggleTextBlocks(editor, "h1");
    expect(save()).toBe("# Intro\n\n<div>x</div>\n\n[r]: https://x.org\n\n---\n\n![p](q.png)\n\n# Outro [d][r]\n");
  });

  it("closes a fence the note left open rather than swallow what is added after it", () => {
    const { editor, save } = open("```\ncode\n");
    append(editor, "After");
    expect(save()).toBe("```\ncode\n```\n\nAfter\n");
  });

  it("deletes a block when the person deletes it, and an emptied note saves empty", () => {
    const { editor, save } = open("One\n\nTwo\n\nThree\n");
    editor.tf.removeNodes({ at: [1] });
    expect(save()).toBe("One\n\nThree\n");
    editor.tf.removeNodes({ at: [1] });
    editor.tf.removeNodes({ at: [0] });
    editor.tf.insertNodes({ type: "p", children: [{ text: "" }] } as never, { at: [0] });
    expect(save()).toBe("");
  });

  // What the editor normalises, said plainly and pinned: only ever in a block the person changed.
  it("normalises a changed block to one style: strong, emphasis, bullets, headings, code, breaks", () => {
    const cases: [string, string][] = [
      ["__strong__ _em_ x\n", "**strong** *em* xy\n"],
      ["* a\n* b\n", "- ay\n- b\n"],
      ["Title\n=====\n", "# Titley\n"],
      ["Hard  \nbreak\n", "Hard\nbreaky\n"],
    ];
    for (const [body, expected] of cases) {
      const { editor, save } = open(body);
      typeInBlock(editor, 0, "y");
      expect(save()).toBe(expected);
    }
    const code = open("    indented\n");
    code.editor.tf.select(code.editor.api.end([0, 0]));
    code.editor.tf.insertText("y");
    expect(code.save()).toBe("```\nindentedy\n```\n");
    // Plate gives each list item its own block, so a change to any item rewrites the list.
    const list = open("*   wide\n*   markers\n\nAfter   this\n");
    typeInBlock(list.editor, 1, "y");
    expect(list.save()).toBe("- wide\n- markersy\n\nAfter   this\n");
  });

  it("changes only the line typed in, in a list with and without boxes, and never gives an item a box", () => {
    const lists = [
      "- [x] Ask for the key\n- [ ] Measure the fence\n  - [ ] Bring string\n- No box here\n",
      "- [ ] Dig\n  1. Clover\n  2. Borage\n- No box here\n",
      "1. Bed\n   - [ ] Weed\n   - No box here\n2. Path\n",
    ];
    for (const body of lists) {
      const lines = body.trimEnd().split("\n");
      lines.forEach((line, index) => {
        // Each item is one line and one block of the editor.
        const { editor, save } = open(body);
        typeInBlock(editor, index, "y");
        const expected = lines.map((each, at) => (at === index ? `${each}y` : each));
        expect(save(), line).toBe(`${expected.join("\n")}\n`);
      });
    }
  });

  it("writes a new note in one plain style", () => {
    const { editor, save } = open("");
    typeInBlock(editor, 0, "Hello ");
    editor.tf.toggleMark("bold");
    editor.tf.insertText("world");
    expect(save()).toBe("Hello **world**\n");
  });
});

describe("alignBlocks", () => {
  it("matches the unchanged start and end, and what is unchanged in between", () => {
    expect(alignBlocks(["a", "b", "c"], ["a", "b", "c"])).toEqual([0, 1, 2]);
    expect(alignBlocks(["a", "b", "c"], ["a", "x", "c"])).toEqual([0, -1, 2]);
    expect(alignBlocks(["a", "b", "c", "d"], ["a", "c", "x", "d"])).toEqual([0, 1 + 1, -1, 3]);
    expect(alignBlocks(["a", "b"], ["x", "a", "b"])).toEqual([-1, 0, 1]);
    expect(alignBlocks(["a", "b"], [])).toEqual([]);
    expect(alignBlocks([], ["a"])).toEqual([-1]);
  });

  it("never crosses over when blocks are repeated or moved", () => {
    expect(alignBlocks(["x", "y", "x"], ["x", "x"])).toEqual([0, 2]);
    const moved = alignBlocks(["a", "b", "c"], ["c", "a", "b"]);
    const kept = moved.filter((index) => index >= 0);
    expect(kept).toEqual([...kept].sort((left, right) => left - right));
    expect(kept).toHaveLength(2);
  });

  it("keeps only the ends when the middle is too large to compare", () => {
    const keys = Array.from({ length: 2_000 }, (_, i) => `k${i}`);
    const pieces = ["k0", ...Array.from({ length: 1_998 }, (_, i) => `p${i}`), "k1999"];
    const matched = alignBlocks(keys, pieces);
    expect(matched[0]).toBe(0);
    expect(matched.at(-1)).toBe(1_999);
    expect(matched.slice(1, -1).every((index) => index === -1)).toBe(true);
  });
});

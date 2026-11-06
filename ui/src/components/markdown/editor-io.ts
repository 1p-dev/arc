import { createPlateEditor, type PlateEditor } from "platejs/react";
import { MarkdownPlugin, markdownToAstProcessor } from "@platejs/markdown";
import { MARKDOWN_EDITOR_PLUGINS } from "./plugins";
import { RAW_BLOCK, canonicalBlocks, readingRaw, type MdNode } from "./round-trip";
import { alignBlocks, rememberSource, restoreSource, type Remembered, type Spans } from "./restore-source";

/** Reading a Markdown text into the rich editor and writing it back without rewriting it (#83). */

function parsed(editor: PlateEditor, markdown: string): MdNode {
  return markdownToAstProcessor(editor, markdown) as unknown as MdNode;
}

/** The text's top-level blocks, as `[start, end)` offsets, read with the editor's own parser. */
function blocksOf(editor: PlateEditor, markdown: string): Spans {
  return (parsed(editor, markdown).children ?? []).flatMap((child) => {
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    return start === undefined || end === undefined ? [] : [[start, end] as [number, number]];
  });
}

/** The writer's text for the editor's blocks: no zero-width space for an empty line (Plate writes one by default). */
export function writeMarkdown(editor: PlateEditor, value?: unknown[]): string {
  return editor.getApi(MarkdownPlugin).markdown.serialize({ preserveEmptyParagraphs: false, ...(value ? { value: value as never } : {}) });
}

/** The editor's blocks for a Markdown text, read as written (no MDX rewriting of `<br>`). Throws when the text cannot be read. */
export function readMarkdown(editor: PlateEditor, markdown: string): unknown[] {
  let failure: unknown = null;
  const value = editor.getApi(MarkdownPlugin).markdown.deserialize(markdown, {
    withoutMdx: true,
    onError: (error: unknown) => {
      failure = error ?? new Error("unreadable");
    },
  });
  if (failure) throw failure;
  return value;
}

const EMPTY_VALUE = [{ type: "p", children: [{ text: "" }] }];

/** The text's blocks the writer would not give back the same: compared after a scratch editor has normalised them, as the real one will. */
function blocksTheEditorChanges(editor: PlateEditor, body: string, value: unknown[]): ReadonlySet<number> {
  const scratch = createPlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    shouldNormalizeEditor: true,
    value: structuredClone(value.length > 0 ? value : EMPTY_VALUE) as never,
  }) as PlateEditor;
  const original = canonicalBlocks(parsed(editor, body));
  const kept = new Set(alignBlocks(original, canonicalBlocks(parsed(editor, writeMarkdown(scratch)))));
  return new Set(original.flatMap((_, index) => (kept.has(index) ? [] : [index])));
}

/**
 * The editor's first value: a text's blocks, each one the editor would change taken whole as a raw piece, or one empty
 * paragraph to hold the caret when it has none. A text the parser cannot read at all comes in as one raw piece, so it
 * is shown and saved as written rather than lost.
 */
export function firstValue(editor: PlateEditor, body: string): unknown[] {
  try {
    const value = readMarkdown(editor, body);
    const changed = blocksTheEditorChanges(editor, body, value);
    const held = changed.size > 0 ? readingRaw(changed, () => readMarkdown(editor, body)) : value;
    return held.length > 0 ? held : EMPTY_VALUE;
  } catch {
    return [{ type: RAW_BLOCK, source: body, children: [{ text: "" }] }];
  }
}

/**
 * What the editor needs to save a text back without rewriting it, from an editor holding that text. Null when it
 * cannot hold it block for block, such as a text with carriage returns, which would sit in the editor's text where a
 * key pressed at a line's end lands after it; such a text is saved as the writer gives it.
 */
export function rememberNote(editor: PlateEditor, body: string): Remembered | null {
  try {
    if (body.includes("\r")) return null;
    const baseline = writeMarkdown(editor);
    const original = canonicalBlocks(parsed(editor, body));
    const written = canonicalBlocks(parsed(editor, baseline));
    if (original.length !== written.length || original.some((block, index) => block !== written[index])) return null;
    return rememberSource(body, baseline, (markdown) => blocksOf(editor, markdown));
  } catch {
    return null;
  }
}

/** The text to save for the editor as it is now: the original text of every block left untouched, the writer's for the rest. Throws when the editor's blocks cannot be written. */
export function savedText(editor: PlateEditor, memory: Remembered | null): string {
  const written = writeMarkdown(editor);
  return memory ? restoreSource(memory, written, (markdown) => blocksOf(editor, markdown)) : written;
}

/** Turn the selected blocks to a type, or back to a paragraph if they are it. Only blocks with text: a raw piece, a picture or a rule has none, and turning one would lose what it holds. */
export function toggleTextBlocks(editor: PlateEditor, type: string): void {
  editor.tf.toggleBlock(type, { match: (node: unknown) => editor.api.isBlock(node as never) && !editor.api.isVoid(node as never) } as never);
}

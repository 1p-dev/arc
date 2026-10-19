import { convertNodesDeserialize, getMergedOptionsDeserialize, markdownToAstProcessor } from "@platejs/markdown";
import { NodeApi, type Path, type Point } from "platejs";
import type { PlateEditor } from "platejs/react";
import { boxIn } from "@/lib/reading-anchor/dom";
import type { Segment } from "@/lib/reading-anchor/geometry";
import { inkBefore, inkOf, sourceIndexOfInk } from "@/lib/reading-anchor/ink";
import { lfOffsets, lfText } from "@/lib/reading-anchor/source-text";

/**
 * Where the rich editor's blocks are in the Markdown they came from, for keeping the reader's place
 * (reading-anchor). Plate converts each top-level Markdown block on its own (`convertNodesDeserialize` over the
 * root's children), and a list becomes one editor block per item, so each Markdown block is a run of top-level
 * editor blocks. Loaded with the editor only (#845).
 */

/** A top-level Markdown block: where its text is (LF-only offsets) and the run of editor blocks it became. */
export interface PlateGroup {
  start: number;
  end: number;
  first: number;
  last: number;
}

type MdBlock = { type: string; value?: string; position?: { start: { offset?: number }; end: { offset?: number } } };

/** A line break written as HTML on its own, which Plate reads as an empty paragraph rather than through its rules. */
function isLoneBreak(block: MdBlock): boolean {
  return block.type === "html" && /^<br\s*\/?>$/i.test(block.value ?? "");
}

/**
 * The runs of editor blocks `markdown`'s blocks became. When the count does not match the editor's (a parse the
 * editor read differently), each editor block is given an equal share of the text instead, which is rough but keeps
 * the place near.
 */
export function plateGroups(editor: PlateEditor, markdown: string): PlateGroup[] {
  const total = editor.children.length;
  try {
    const options = getMergedOptionsDeserialize(editor, {});
    const root = markdownToAstProcessor(editor, markdown) as unknown as { children: MdBlock[] };
    const toLf = lfOffsets(markdown);
    const groups: PlateGroup[] = [];
    let index = 0;
    for (const block of root.children) {
      const count = isLoneBreak(block) ? 1 : convertNodesDeserialize([block] as never, {}, options).length;
      const start = block.position?.start.offset;
      const end = block.position?.end.offset;
      if (count > 0 && start !== undefined && end !== undefined) {
        groups.push({ start: toLf(start), end: toLf(end), first: index, last: index + count - 1 });
      }
      index += count;
    }
    if (index === total) return groups;
  } catch {
    // Unreadable as Markdown here: shared out below.
  }
  const length = lfText(markdown).length;
  return Array.from({ length: total }, (_, i) => ({
    start: Math.floor((i * length) / total),
    end: Math.floor(((i + 1) * length) / total),
    first: i,
    last: i,
  }));
}

function blockElement(editor: PlateEditor, index: number): HTMLElement | null {
  const node = editor.children[index];
  if (!node) return null;
  try {
    return editor.api.toDOMNode(node) ?? null;
  } catch {
    return null;
  }
}

/** Each Markdown block's run of editor blocks as one box. */
export function plateSegments(editor: PlateEditor, scroller: HTMLElement, groups: PlateGroup[]): Segment[] {
  const segments: Segment[] = [];
  for (const group of groups) {
    const first = blockElement(editor, group.first);
    const last = blockElement(editor, group.last);
    if (first && last) segments.push({ start: group.start, end: group.end, top: boxIn(scroller, first).top, bottom: boxIn(scroller, last).bottom });
  }
  return segments;
}

type TextEntry = { path: Path; text: string };

function groupTexts(editor: PlateEditor, group: PlateGroup): TextEntry[] {
  const entries: TextEntry[] = [];
  for (let index = group.first; index <= group.last; index += 1) {
    const node = editor.children[index];
    if (!node) continue;
    for (const [text, path] of NodeApi.texts(node)) entries.push({ path: [index, ...path], text: text.text });
  }
  return entries;
}

function groupAt(groups: PlateGroup[], offset: number): PlateGroup | null {
  let found: PlateGroup | null = null;
  for (const group of groups) {
    if (group.start > offset) return found && offset <= found.end ? found : group;
    found = group;
  }
  return found;
}

/** The editor point at `offset` in the LF-only Markdown `text`: in the block it became, before the same visible character. */
export function platePointAt(editor: PlateEditor, groups: PlateGroup[], text: string, offset: number): Point | null {
  const group = groupAt(groups, offset);
  if (!group) return null;
  const entries = groupTexts(editor, group);
  const ink = inkOf(entries.map((entry) => entry.text).join(""));
  let k = offset <= group.start ? 0 : inkBefore(text.slice(group.start, group.end), ink, offset - group.start);
  for (const { path, text: chars } of entries) {
    for (let i = 0; i < chars.length; i += 1) {
      if (/\s/.test(chars[i])) continue;
      if (k === 0) return { path, offset: i };
      k -= 1;
    }
  }
  const last = entries[entries.length - 1];
  return last ? { path: last.path, offset: last.text.length } : null;
}

/** Where an editor point is in the LF-only Markdown `text` the editor's content serialises to. */
export function plateOffsetOf(editor: PlateEditor, groups: PlateGroup[], text: string, point: Point): number | null {
  const group = groups.find((g) => g.first <= point.path[0] && point.path[0] <= g.last);
  if (!group) return null;
  const entries = groupTexts(editor, group);
  let k = 0;
  for (const entry of entries) {
    const same = entry.path.length === point.path.length && entry.path.every((step, i) => step === point.path[i]);
    if (same) {
      k += inkOf(entry.text.slice(0, point.offset)).length;
      break;
    }
    k += inkOf(entry.text).length;
  }
  const ink = inkOf(entries.map((entry) => entry.text).join(""));
  return group.start + sourceIndexOfInk(text.slice(group.start, group.end), ink, k);
}

/** The start of the first editor block whose top is in view, so a caret there can be typed at without the view moving. */
export function plateFirstPointInView(editor: PlateEditor, scroller: HTMLElement): Point | null {
  const top = scroller.scrollTop;
  for (let index = 0; index < editor.children.length; index += 1) {
    const el = blockElement(editor, index);
    if (!el) continue;
    const box = boxIn(scroller, el);
    if (box.top < top - 1) continue;
    return box.top < top + scroller.clientHeight ? (editor.api.start([index]) ?? null) : null;
  }
  return null;
}

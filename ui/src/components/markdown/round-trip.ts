import { convertChildrenDeserialize, convertNodesSerialize } from "@platejs/markdown";
import type { Span } from "./restore-source";
import { UNDERLINE_NODE, groupUnderlines, writeUnderline } from "./underline";

/**
 * How the rich Markdown editor (notes, the file tab's visual mode, a card's markdown field) reads a text and writes it back without rewriting it (#83). Ported from Fold Enterprise's editor, which copied Player One's and fixed it there first.
 *
 * Plate's Markdown plugin on its own turns a text into editor blocks and writes the whole text out again in its own style: `__bold__` becomes `**bold**`, a setext heading becomes `#`, table alignment is dropped, a reference link and its definition vanish, HTML comes back escaped, and `[[wikilinks]]`, `#tags` and callout markers come back as `\\[\\[`, `\\#` and `\\[!`. Three things here stop that:
 *
 * 1. What the editor has no element for comes in as a raw piece it shows and writes back verbatim (`remarkKeepRaw` and the raw rules): HTML, reference links and their definitions, footnotes, a picture that is not alone on its line, a link with a title.
 * 2. A block enters the editor only if the writer gives back the same parse tree for it; any other comes in whole as a raw piece (`canonicalBlocks`, with the check in editor-io.ts). This is decided by evidence, not by a list, so a shape nobody thought of cannot be lost: a quote holding a list, a list starting at 3, a code block's title.
 * 3. Every top-level block the person did not change is written back as its original text, byte for byte (restore-source.ts), as GitLab's rich editor keeps the source of the blocks nobody touched.
 *
 * The writer also leaves wikilinks, tags and callout markers unescaped, writes `-` bullets, `*` emphasis and tight lists (`STRINGIFY`), and underline as `<u>text</u>` (underline.ts).
 */

interface Point {
  offset?: number;
}
/** The part of an mdast node this module reads. */
export interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: Point; end: Point };
  [key: string]: unknown;
}

/** The editor's element types for a raw piece, a block or inline, holding the source it came from. */
export const RAW_BLOCK = "md_raw_block";
export const RAW_INLINE = "md_raw_inline";

/** Raw at block level: HTML blocks, link definitions, footnote definitions. */
const RAW_FLOW = new Set(["html", "definition", "footnoteDefinition"]);
/** Raw inside text: inline HTML, reference links and images, footnote references. */
const RAW_PHRASING = new Set(["html", "linkReference", "imageReference", "footnoteReference"]);
/** Nodes whose children are text-level. */
const PHRASING = new Set(["paragraph", "heading", "tableCell", "emphasis", "strong", "delete", "link", UNDERLINE_NODE]);

function sourceOf(node: MdNode, source: string): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined && end <= source.length) return source.slice(start, end);
  return node.value ?? "";
}

/**
 * Whether text-level content needs its source kept. Plate holds a picture only as a block of its own, so one beside text would split its paragraph, and one inside a link would vanish; its link element keeps no title.
 */
function rawInText(node: MdNode, parent: MdNode, top: boolean): boolean {
  if (RAW_PHRASING.has(node.type)) return true;
  if (node.type === "image") return !(top && parent.type === "paragraph" && parent.children?.length === 1);
  if (node.type === "link") return Boolean(node.title) || (node.children ?? []).some((child) => child.type === "image");
  return false;
}

const NO_BLOCKS: ReadonlySet<number> = new Set();
/** The top-level blocks the next read takes whole as raw pieces. */
let rawBlocks = NO_BLOCKS;

/** Run a read that takes these top-level blocks whole as raw pieces. A read is synchronous, so this holds only for it. */
export function readingRaw<T>(blocks: ReadonlySet<number>, read: () => T): T {
  rawBlocks = blocks;
  try {
    return read();
  } finally {
    rawBlocks = NO_BLOCKS;
  }
}

/** A remark plugin for reading only: replaces what the editor cannot hold with raw pieces carrying their exact source. */
export function remarkKeepRaw() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const source = typeof file.value === "string" ? file.value : "";
    const walk = (node: MdNode, phrasing: boolean, top: boolean) => {
      if (!node.children) return;
      if (phrasing) node.children = groupUnderlines(node.children);
      node.children = node.children.map((child, index) => {
        const raw = (node.type === "root" && rawBlocks.has(index)) || (phrasing ? rawInText(child, node, top) : RAW_FLOW.has(child.type));
        if (raw) return { type: phrasing ? "mdRawInline" : "mdRawBlock", value: sourceOf(child, source) };
        walk(child, PHRASING.has(child.type), node.type === "root");
        return child;
      });
    };
    walk(tree, false, false);
  };
}

/** A node as a comparison sees it: no position, tight and loose lists alike, a hard break the same as a line break, adjacent text as one. */
function canonical(node: MdNode): Record<string, unknown> {
  const { position: _position, spread: _spread, data: _data, children, ...rest } = node;
  if (!children) return rest;
  const merged: Record<string, unknown>[] = [];
  for (const child of children) {
    const next = child.type === "break" ? { type: "text", value: "\n" } : canonical(child);
    const last = merged.at(-1);
    if (next.type === "text" && last?.type === "text") last.value = `${String(last.value)}${String(next.value)}`;
    else merged.push(next);
  }
  return { ...rest, children: merged };
}

/** A parsed note's top-level blocks, as text that is equal when two blocks mean the same, however each was written. */
export function canonicalBlocks(root: MdNode): string[] {
  return (root.children ?? []).map((child) => JSON.stringify(canonical(child)));
}

type Rule = {
  mark?: true;
  deserialize?: (node: MdNode, deco: unknown, options: unknown) => unknown;
  serialize?: (node: Record<string, unknown>, options: unknown) => unknown;
};
type ReadChildren = (children: MdNode[], deco: unknown, options: unknown) => unknown[];
type WriteChildren = (children: unknown, options: unknown) => unknown[];

type MdImage = { alt?: string | null; title?: string | null; url: string };

/** The rules added to Plate's: the raw pieces, the image rule, and tables that keep their alignment. */
export const RULES: Record<string, Rule> = {
  mdRawBlock: { deserialize: (node) => ({ type: RAW_BLOCK, source: node.value ?? "", children: [{ text: "" }] }) },
  mdRawInline: { deserialize: (node) => ({ type: RAW_INLINE, source: node.value ?? "", children: [{ text: "" }] }) },
  [RAW_BLOCK]: { serialize: (node) => ({ type: "html", value: String(node.source ?? "") }) },
  [RAW_INLINE]: { serialize: (node) => ({ type: "html", value: String(node.source ?? "") }) },
  // An image's alt text and its own title, each kept as written (the library's rule turned the alt into a title).
  img: {
    deserialize: (node) => {
      const image = node as unknown as MdImage;
      return {
        caption: [{ text: image.alt ?? "" }],
        children: [{ text: "" }],
        type: "img",
        url: image.url,
        ...(image.title ? { title: image.title } : {}),
      };
    },
    serialize: (node) => {
      const caption = node.caption as { text: string }[] | undefined;
      return {
        children: [{ alt: caption?.map((part) => part.text).join("") || undefined, title: node.title ?? null, type: "image", url: node.url }],
        type: "paragraph",
      };
    },
  },
  // Underline as `<u>text</u>` (underline.ts): Plate's own rule writes an MDX tag the writer cannot write.
  underline: {
    mark: true,
    deserialize: (node, deco, options) =>
      (convertChildrenDeserialize as unknown as ReadChildren)(node.children ?? [], { underline: true, ...(deco as object) }, options),
    serialize: () => ({ type: UNDERLINE_NODE, children: [] }),
  },
  // A leading line break is kept: Plate's own rule strips it, which joins the words after a mark to the line before.
  text: { deserialize: (node, deco) => ({ ...(deco as object), text: node.value ?? "" }) },
  // A cell's text stays in one paragraph, with its alignment on the table. Plate's own rule makes a block of each link or raw piece in a cell, and loses them.
  table: {
    deserialize: (node, deco, options) => ({
      align: node.align,
      type: "table",
      children: (node.children ?? []).map((row, rowIndex) => ({
        type: "tr",
        children: (row.children ?? []).map((cell) => ({
          type: rowIndex === 0 ? "th" : "td",
          children: [{ type: "p", children: (convertChildrenDeserialize as unknown as ReadChildren)(cell.children ?? [], deco, options) }],
        })),
      })),
    }),
    serialize: (node, options) => ({ align: node.align, type: "table", children: (convertNodesSerialize as unknown as WriteChildren)(node.children, options) }),
  },
};

interface WriterState {
  safe: (value: string, config: { before: string; after: string }) => string;
  stack: string[];
}
interface WriterInfo {
  before: string;
  after: string;
}

/** Obsidian's syntax inside text that the writer must not escape: wikilinks and embeds, and tags (a `#` after a space or the line's start, then a name that is not only digits). */
const NOTE_SYNTAX = /!?\[\[[^[\]\n]+\]\]|(?<=^|\s)#[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*/gu;
/** A callout's marker at the start of a quote: `[!note]`, `[!tip]-`. */
const CALLOUT = /^\[![^\]\n]+\][+-]?/;

/**
 * Text without the spaces Markdown ignores at the start and end of a line. A person's unfinished line often ends in a space, and the writer would otherwise spell it `&#x20;` to keep it.
 */
function withoutEdgeSpaces(text: string, info: WriterInfo): string {
  let value = text.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n");
  if (info.before === "" || /\s$/.test(info.before)) value = value.replace(/^[ \t]+/, "");
  if (info.after === "" || info.after === "\n") value = value.replace(/[ \t]+$/, "");
  return value;
}

/** The writer's handler for text: escapes as the default does, except around a note's own syntax, which is written as it is. */
export function writeText(node: { value: string }, _parent: unknown, state: WriterState, info: WriterInfo): string {
  const value = withoutEdgeSpaces(node.value, info);
  const kept: Span[] = [];
  const callout = state.stack.includes("blockquote") ? CALLOUT.exec(value) : null;
  if (callout) kept.push([0, callout[0].length]);
  for (const match of value.matchAll(NOTE_SYNTAX)) {
    const start = match.index;
    const previous = kept.at(-1);
    if (previous && start < previous[1]) continue;
    // A tag needs a space before it, and the text before this node may not end in one.
    if (start === 0 && match[0].startsWith("#") && info.before !== "" && !/\s/.test(info.before)) continue;
    kept.push([start, start + match[0].length]);
  }
  if (kept.length === 0) return state.safe(value, info);
  let out = "";
  let at = 0;
  // In a table a bare pipe would end the cell, as `[[note|text]]` would.
  const inTable = state.stack.includes("tableCell");
  for (const [start, end] of kept) {
    if (start > at) out += state.safe(value.slice(at, start), { before: at === 0 ? info.before : value.charAt(at - 1), after: value.charAt(start) });
    const piece = value.slice(start, end);
    out += inTable ? piece.replaceAll("|", "\\|") : piece;
    at = end;
  }
  if (at < value.length) out += state.safe(value.slice(at), { before: value.charAt(at - 1), after: info.after });
  return out;
}

/** List items written tight: Plate leaves an item's `spread` unset, which the writer reads as loose and puts a blank line before a nested list. */
function tightItems(_left: MdNode, _right: MdNode, parent: MdNode): number | undefined {
  return parent.type === "listItem" && typeof parent.spread !== "boolean" ? 0 : undefined;
}

/** remark-stringify's options for the editor: Obsidian's and most notes' own style. */
export const STRINGIFY = {
  bullet: "-",
  emphasis: "*",
  strong: "*",
  fences: true,
  listItemIndent: "one",
  join: [tightItems],
  handlers: { text: writeText, [UNDERLINE_NODE]: writeUnderline },
} as const;


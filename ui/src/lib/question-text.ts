/**
 * The words of a question the operator is asked, and of its context, read into a small tree a surface draws (Frank,
 * 26 Nov 2026: "no formatting, links dont work"). One reader for every place a
 * question shows: the org pop-up's Needs you, the bell, the Alerts page (`QuestionText`), and Live arc, which gets the
 * same code through the bundle Arc ships to apps.
 *
 * It reads a small, safe part of Markdown, the part a short card needs:
 * - paragraphs, split by a blank line, and line breaks within one (a written `\n`, as an agent's JSON-escaped string
 *   carries it, counts as one);
 * - `**bold**` and `__bold__`, `*italic*` and `_italic_`, `` `code` ``;
 * - short lists, each line starting `- `, `* `, `• ` or `1. ` / `1) `;
 * - a heading (`# `) as a bold line, so no card shouts;
 * - links: `[words](address)` and a bare `https://` or `workspace://` address, kept only when the cards' allow-list
 *   passes the address (`isAllowedLinkHref`: `https:`, `mailto:`, `tel:`, `/…`, `workspace://`). Any other link stays
 *   as its words.
 *
 * Nothing else is read: every other character is shown as written. It never makes HTML, and a tag is text. The tree
 * holds only plain strings, so a surface draws it with text nodes and its own elements.
 *
 * The question itself is a title (on Live arc, the button that opens the asker's chat), so it takes the inline part
 * only (`questionInline`): bold, italic, code and line breaks, with a link kept as its words.
 */
import { isAllowedLinkHref } from "@/lib/link-allow-list";

export type QuestionInline =
  | { t: "text"; text: string }
  | { t: "strong"; children: QuestionInline[] }
  | { t: "em"; children: QuestionInline[] }
  | { t: "code"; text: string }
  | { t: "link"; href: string; children: QuestionInline[] }
  | { t: "br" };

export type QuestionBlock =
  | { t: "p"; children: QuestionInline[] }
  | { t: "ul"; items: QuestionInline[][] }
  | { t: "ol"; start: number; items: QuestionInline[][] };

/** Past this many characters the rest is not read for formatting: a card's text is short, and this bounds the work. */
const MAX_CHARS = 20_000;

/** A written `\n` (an LLM's JSON-escaped string) and Windows line ends, as the runtime normalises a channel's copy. */
function normalise(source: string): string {
  return source
    .slice(0, MAX_CHARS)
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n?/g, "\n");
}

const BULLET = /^\s{0,3}[-*•]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;

/** The context: paragraphs, lists and links. */
export function questionBlocks(source: unknown): QuestionBlock[] {
  if (typeof source !== "string" || source.trim() === "") return [];
  const blocks: QuestionBlock[] = [];
  let para: string[] = [];
  let list: { kind: "ul" | "ol"; start: number; items: string[] } | null = null;
  const endPara = () => {
    if (para.length) blocks.push({ t: "p", children: inlineLines(para, true) });
    para = [];
  };
  const endList = () => {
    if (list) {
      const items = list.items.map((item) => inline(item, true));
      blocks.push(list.kind === "ul" ? { t: "ul", items } : { t: "ol", start: list.start, items });
    }
    list = null;
  };
  for (const line of normalise(source).split("\n")) {
    if (line.trim() === "") {
      endPara();
      endList();
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      endPara();
      const kind = bullet ? "ul" : "ol";
      if (!list || list.kind !== kind) {
        endList();
        list = { kind, start: numbered ? Number(numbered[1]) : 1, items: [] };
      }
      list.items.push(bullet ? bullet[1] : (numbered as RegExpExecArray)[2]);
      continue;
    }
    endList();
    const heading = HEADING.exec(line);
    if (heading) {
      endPara();
      blocks.push({ t: "p", children: [{ t: "strong", children: inline(heading[1], true) }] });
      continue;
    }
    para.push(line.trim());
  }
  endPara();
  endList();
  return blocks;
}

/** The question: bold, italic, code and line breaks; a link is its words, since the question is itself a control. */
export function questionInline(source: unknown): QuestionInline[] {
  if (typeof source !== "string" || source.trim() === "") return [];
  return inlineLines(
    normalise(source)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
    false,
  );
}

/** The plain words, for a one-line place (a table cell, an accessible name): the formatting marks gone. */
export function questionPlain(source: unknown): string {
  const words: string[] = [];
  const walk = (nodes: QuestionInline[]) => {
    for (const node of nodes) {
      if (node.t === "text" || node.t === "code") words.push(node.text);
      else if (node.t === "br") words.push(" ");
      else walk(node.children);
    }
  };
  walk(questionInline(source));
  return words.join("").replace(/\s+/g, " ").trim();
}

function inlineLines(lines: string[], links: boolean): QuestionInline[] {
  const out: QuestionInline[] = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push({ t: "br" });
    out.push(...inline(line, links));
  });
  return out;
}

/**
 * The marks, in the order they bind: code first (nothing inside it is read), then a written link, a bare address,
 * bold and italic. The earliest match in the text wins; what is before it is text.
 */
const MARKS: { name: "code" | "link" | "bare" | "strong" | "em"; re: RegExp }[] = [
  { name: "code", re: /`([^`\n]+)`/ },
  // An address may hold one level of brackets of its own (`https://en.wikipedia.org/wiki/Arc_(film)`).
  { name: "link", re: /\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/ },
  { name: "bare", re: /(?:https|workspace):\/\/[^\s<>"'`[\]]+/i },
  { name: "strong", re: /\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/ },
  { name: "em", re: /(?<![*\w])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![*\w])|(?<![_\w])_(?!\s)([^_\n]+?)(?<!\s)_(?![_\w])/ },
];

/** A bare address ends before trailing punctuation, and before a closing bracket it did not open. */
function trimBare(url: string): string {
  let end = url.length;
  while (end > 0 && /[.,;:!?]/.test(url[end - 1])) end -= 1;
  let trimmed = url.slice(0, end);
  while (trimmed.endsWith(")") && (trimmed.match(/\(/g) ?? []).length < (trimmed.match(/\)/g) ?? []).length) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function inline(text: string, links: boolean, depth = 0): QuestionInline[] {
  const out: QuestionInline[] = [];
  let rest = text;
  while (rest !== "") {
    let best: { name: (typeof MARKS)[number]["name"]; match: RegExpExecArray } | null = null;
    for (const mark of MARKS) {
      const match = mark.re.exec(rest);
      if (match && (!best || match.index < best.match.index)) best = { name: mark.name, match };
    }
    if (!best || depth > 4) {
      pushText(out, rest);
      break;
    }
    const { name, match } = best;
    pushText(out, rest.slice(0, match.index));
    let used = match[0].length;
    if (name === "code") out.push({ t: "code", text: match[1] });
    else if (name === "link") {
      const words = inline(match[1], false, depth + 1);
      const href = match[2];
      if (links && isAllowedLinkHref(href)) out.push({ t: "link", href: href.trim(), children: words });
      else pushAll(out, words);
    } else if (name === "bare") {
      const url = trimBare(match[0]);
      used = url.length;
      if (links && isAllowedLinkHref(url)) out.push({ t: "link", href: url, children: [{ t: "text", text: url }] });
      else pushText(out, url);
    } else if (name === "strong") out.push({ t: "strong", children: inline(match[1] ?? match[2], links, depth + 1) });
    else out.push({ t: "em", children: inline(match[1] ?? match[2], links, depth + 1) });
    rest = rest.slice(match.index + used);
  }
  return out;
}

/** Nodes a refused or title link leaves: its words, joined to the text beside them. */
function pushAll(out: QuestionInline[], nodes: QuestionInline[]) {
  for (const node of nodes) {
    if (node.t === "text") pushText(out, node.text);
    else out.push(node);
  }
}

function pushText(out: QuestionInline[], text: string) {
  if (text === "") return;
  const last = out[out.length - 1];
  if (last && last.t === "text") last.text += text;
  else out.push({ t: "text", text });
}

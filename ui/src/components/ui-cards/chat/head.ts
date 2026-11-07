/**
 * The head of a card an agent built from components, or filled from a recipe (private-repo/1p/plans/ui-cards/,
 * fault 1): the record's title, with the record's summary under it when it has one, and nothing when it has neither
 * (private-repo/1p/plans/ui-cards/, fault 4).
 *
 * `ui_show` stores a title and a summary with every card (BUILD.md S2). The card's components do not carry them, so
 * the mount draws them over the card (chat/CardHead.tsx), the title as the reply's 15 px line and the summary as the
 * quiet line under it, the demo's stays head ("Three nights in Munich" over "Fri 17 to Mon 20 Oct · 1 room").
 *
 * The card's own head wins: nothing is drawn over a form that names itself, or over a card whose root column opens
 * with a heading or with the title's own words (a summary drawn over a card that says its title would sit above that
 * title). A summary the card already says as one of its first lines is not said twice. A root column with `hideTitle`
 * (a mail client's compose window, whose To and Subject say what it is) draws no title, only its summary; the title
 * still names the card's tab and its answer. Decided from the record alone,
 * so a reload and a second tab draw the same head; the recipe a card came from plays no part (DECISIONS 76).
 */
import type { CardRecord } from "../host/cardRecord";

export type CardHeadText = { title: string | null; summary: string | null };

type Component = { id?: unknown; component?: unknown; children?: unknown; text?: unknown; variant?: unknown; title?: unknown; hideTitle?: unknown };

/** A heading that opens the card, alone or under an overline, heads it: the variants a title and its sections use. */
const HEADINGS: ReadonlySet<string> = new Set(["h1", "h2", "h3"]);

/** How many of the root column's first lines are read for words the head would repeat: a title and its line. */
const OPENING_LINES = 2;

/** A JSON Pointer read (RFC 6901) into the card's data, for a Text whose words are bound. */
function readPointer(data: unknown, pointer: string): unknown {
  if (!pointer.startsWith("/")) return undefined;
  let node = data;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (node === null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

const words = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

function textOf(component: Component, data: unknown): string | null {
  const text = component.text;
  if (typeof text === "string") return text;
  const path = (text as { path?: unknown } | null)?.path;
  if (typeof path === "string") {
    const value = readPointer(data, path);
    return typeof value === "string" ? value : null;
  }
  return null;
}

export function cardHead(card: Pick<CardRecord, "title" | "summary" | "spec" | "data">): CardHeadText | null {
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  const byId = new Map(components.map((component) => [component.id, component]));
  const root = byId.get("root");
  if (root?.component === "FormFlow" && typeof root.title === "string" && root.title.trim()) return null;
  const opening: Component[] = [];
  // A deck heads itself: its label is the fan's title and its line under the stack carries the summary (the demo's
  // stack has no head). One with no label keeps the title over it.
  const deck = root?.component === "CardStack" ? root : root?.component === "Column" && Array.isArray(root.children) ? byId.get(root.children[0]) : undefined;
  if (deck?.component === "CardStack") {
    const label = (deck as { label?: unknown }).label;
    if (typeof label === "string" && label.trim()) return null;
    return typeof card.title === "string" && card.title.trim() ? { title: card.title.trim(), summary: null } : null;
  }
  if (root?.component === "Column" && Array.isArray(root.children)) {
    let lines: unknown[] = root.children;
    // A head row opens with its first column's lines: a title column beside a pill (the status card's live state, a
    // menu's "Updated today"), or the Row's own first Text.
    const first = byId.get(lines[0]);
    if (first?.component === "Row" && Array.isArray(first.children)) {
      const inner = byId.get(first.children[0]);
      if (inner?.component === "Column" && Array.isArray(inner.children)) lines = inner.children;
      else if (inner?.component === "Text") lines = first.children;
    }
    for (const id of lines.slice(0, OPENING_LINES)) {
      const child = byId.get(id);
      if (child?.component !== "Text") break;
      opening.push(child);
    }
  }
  const heading = (line: Component | undefined) => typeof line?.variant === "string" && HEADINGS.has(line.variant);
  // A heading first, or an eyebrow over a heading (the accommodation card's overline and h1), heads the card.
  if (heading(opening[0]) || (opening[0]?.variant === "overline" && heading(opening[1]))) return null;
  const said = new Set(opening.map((line) => textOf(line, card.data)).filter((text): text is string => text !== null).map(words));
  const fresh = (text: unknown): string | null => (typeof text === "string" && text.trim() && !said.has(words(text)) ? text.trim() : null);
  if (typeof card.title === "string" && said.has(words(card.title))) return null;
  const title = root?.component === "Column" && root.hideTitle === true ? null : fresh(card.title);
  const summary = fresh(card.summary);
  return title || summary ? { title, summary } : null;
}

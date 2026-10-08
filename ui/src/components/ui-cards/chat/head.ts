/**
 * The head of a card: the record's title over one line, the record's summary when it has one, else the card's own
 * line, never both, and nothing when neither (planning/ui-cards/lanes/layout-3.md, fault 4). The same rule for a
 * card built from components (`cardHead`, drawn by the mount) and a card shown before recipes (`withHeadLine`,
 * drawn in its own head).
 *
 * The head of a card an agent built from components (planning/ui-cards/lanes/thread-2.md, fault 1).
 *
 * `ui_show` stores a title and a summary with every card (BUILD.md S2). A card shown before recipes draws them
 * itself, as the heading the retired expander put at the top of its root column (DECISIONS 60: its components are
 * frozen, and it carries `recipe`); a card composed from components carries them only in the record, so the mount draws them over the card
 * (chat/CardHead.tsx), the title as the reply's 15 px line and the summary as the quiet line under it, the
 * demo's stays head ("Three nights in Munich" over "Fri 17 to Mon 20 Oct · 1 room").
 *
 * The card's own head wins: nothing is drawn over a card shown before recipes, over a form that names itself, or over a card
 * whose root column opens with a heading or with the title's own words (a summary drawn over a card that
 * says its title would sit above that title). A summary the card already says as one of its first lines is
 * not said twice. Decided from the record alone, so a reload and a second tab draw the same head.
 */
import type { CardRecord } from "../host/cardRecord";

export type CardHeadText = { title: string | null; summary: string | null };

type Component = { id?: unknown; component?: unknown; children?: unknown; text?: unknown; variant?: unknown; title?: unknown };

/** Whether a component's words are bound to the data model's `pointer`. */
const boundTo = (component: Component | undefined, pointer: string): boolean => (component?.text as { path?: unknown } | null)?.path === pointer;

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

export function cardHead(card: Pick<CardRecord, "title" | "summary" | "recipe" | "spec" | "data">): CardHeadText | null {
  if (card.recipe) return null;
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
  const title = fresh(card.title);
  const summary = fresh(card.summary);
  return title || summary ? { title, summary } : null;
}

/**
 * The head of a card shown before recipes, by the same rule (fault 4). Such a card heads itself (the retired
 * expander's heading): its title (`Text#title`, bound to /title), then its line (`Text#description`, bound to
 * /description), in its root column or in the head row beside a status card's live pill. When the record has a
 * summary, the summary is that line: it is drawn as the data's /description, and a card with no line of its own
 * gains one under its title, in the same column, so the pill keeps its place on the title's line. Without a
 * summary the card is drawn as it was stored.
 *
 * A card whose title is followed by its own words (a confirm's body, a question's prompt) keeps them: they are what
 * the card asks, not a line under a title. Decided from the record alone, so a reload and a second tab draw the same.
 */
export function withHeadLine(card: CardRecord): CardRecord {
  const summary = typeof card.summary === "string" ? card.summary.trim() : "";
  if (!card.recipe || !summary) return card;
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  const title = components.find((component) => component.id === "title");
  if (title?.component !== "Text" || !boundTo(title, "/title")) return card;
  const parent = components.find((component) => Array.isArray(component.children) && component.children.includes("title"));
  if (!parent) return card;
  const siblings = parent.children as string[];
  const at = siblings.indexOf("title");
  const next = components.find((component) => component.id === siblings[at + 1]);
  const data = { ...card.data, description: summary };
  if (next?.id === "description" && next.component === "Text" && boundTo(next, "/description")) return { ...card, data };
  // The card's own words under its title, or /description meaning something else on this card: drawn as stored.
  if (next?.component === "Text" && (next.variant === undefined || next.variant === "body")) return card;
  if (components.some((component) => component.id === "description" || boundTo(component, "/description"))) return card;
  const line = { id: "description", component: "Text", text: { path: "/description" } };
  const lined = components.map((component) =>
    component === parent ? { ...component, children: [...siblings.slice(0, at + 1), "description", ...siblings.slice(at + 1)] } : component,
  );
  return { ...card, spec: { ...card.spec, components: [...lined, line] as CardRecord["spec"]["components"] }, data };
}

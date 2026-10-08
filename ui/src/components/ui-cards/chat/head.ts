/**
 * The head of a card an agent built from components (planning/ui-cards/lanes/thread-2.md, fault 1).
 *
 * `ui_show` stores a title and a summary with every card (BUILD.md S2). A template draws them itself, as the
 * heading part at the top of its root column (`runtime/src/ui-cards/templates/catalogue/parts.ts`, `heading`);
 * a card composed from components carries them only in the record, so the mount draws them over the card
 * (chat/CardHead.tsx), the title as the reply's 15 px line and the summary as the quiet line under it, the
 * demo's stays head ("Three nights in Munich" over "Fri 17 to Mon 20 Oct · 1 room").
 *
 * The card's own head wins: nothing is drawn over a template, over a form that names itself, or over a card
 * whose root column opens with a heading or with the title's own words (a summary drawn over a card that
 * says its title would sit above that title). A summary the card already says as one of its first lines is
 * not said twice. Decided from the record alone, so a reload and a second tab draw the same head.
 */
import type { CardRecord } from "../host/cardRecord";

export type CardHeadText = { title: string | null; summary: string | null };

type Component = { id?: unknown; component?: unknown; children?: unknown; text?: unknown; variant?: unknown; title?: unknown };

/** A heading that opens the card heads it: the variants a template's title and its sections use. */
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

export function cardHead(card: Pick<CardRecord, "title" | "summary" | "template" | "spec" | "data">): CardHeadText | null {
  if (card.template) return null;
  const components = (Array.isArray(card.spec?.components) ? card.spec.components : []) as Component[];
  const byId = new Map(components.map((component) => [component.id, component]));
  const root = byId.get("root");
  if (root?.component === "FormFlow" && typeof root.title === "string" && root.title.trim()) return null;
  const opening: Component[] = [];
  if (root?.component === "Column" && Array.isArray(root.children)) {
    for (const id of root.children.slice(0, OPENING_LINES)) {
      const child = byId.get(id);
      if (child?.component !== "Text") break;
      opening.push(child);
    }
  }
  if (opening[0] && typeof opening[0].variant === "string" && HEADINGS.has(opening[0].variant)) return null;
  const said = new Set(opening.map((line) => textOf(line, card.data)).filter((text): text is string => text !== null).map(words));
  const fresh = (text: unknown): string | null => (typeof text === "string" && text.trim() && !said.has(words(text)) ? text.trim() : null);
  if (typeof card.title === "string" && said.has(words(card.title))) return null;
  const title = fresh(card.title);
  const summary = fresh(card.summary);
  return title || summary ? { title, summary } : null;
}

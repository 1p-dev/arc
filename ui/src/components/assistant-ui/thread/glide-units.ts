/**
 * What moves as one piece when the thread glides (row-glide.ts): a row, or, in a reply, its name line, each block of
 * its text, each card and its footer. A reply is split because it grows in the middle: what stands above the new line
 * rises and the footer under it does not, so the two cannot share one movement.
 */

/** On a reply's body: its children are the reply's parts. */
export const GLIDE_BODY = "data-glide-body";

/** On the room a running reply keeps under its text (ReplyRoom.tsx). It is empty, so it is not a piece. */
export const GLIDE_ROOM = "data-glide-room";

/** On what is no piece of the thread: its empty tail, and what is laid over it out of the flow. */
export const GLIDE_IGNORE = "data-glide-ignore";

const BODY = `[${GLIDE_BODY}]`;
const FOOTER = "[data-progress-slot]";
/** The words of a reply (smart-text.tsx): each of its blocks, a paragraph, a list or a table, is a piece. */
const WORDS = '[data-chat-text-part="reply"]';

export type GlidePiece = {
  readonly el: HTMLElement;
  /** The thread row it is in: a child of the thread's content. */
  readonly row: HTMLElement;
  readonly part: "row" | "head" | "body" | "footer";
  /** Its place among the parts of its reply's body, which outlives a part that React draws afresh. */
  readonly index: number;
};

const elementsIn = (parent: Element): HTMLElement[] =>
  Array.from(parent.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute(GLIDE_ROOM) && !child.hasAttribute(GLIDE_IGNORE),
  );

/** `element`, or, where it holds a `selector`, the pieces `inside` makes of that and the siblings on the way to it. */
function split(element: HTMLElement, selector: string, inside: (found: HTMLElement) => HTMLElement[]): HTMLElement[] {
  if (element.matches(selector)) return inside(element);
  if (!element.querySelector(selector)) return [element];
  return elementsIn(element).flatMap((child) => split(child, selector, inside));
}

/** Words draw in one `.prose` or, for a voice reply, several and the quotes between them. */
const blocksOf = (words: HTMLElement): HTMLElement[] =>
  elementsIn(words).flatMap((child) => (child.classList.contains("prose") ? elementsIn(child) : [child]));

/** The pieces of one thread row, top to bottom. */
export function piecesOf(row: HTMLElement): GlidePiece[] {
  const body = row.matches(BODY) ? row : row.querySelector<HTMLElement>(BODY);
  if (!body) return [{ el: row, row, part: "row", index: 0 }];
  const parts = elementsIn(body).flatMap((part) => split(part, WORDS, blocksOf));
  const inBody = new Set(parts);
  return split(row, BODY, () => parts).map((el) => ({
    el,
    row,
    part: inBody.has(el) ? "body" : el.matches(FOOTER) ? "footer" : body.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING ? "footer" : "head",
    index: inBody.has(el) ? parts.indexOf(el) : 0,
  }));
}

/**
 * The thread's rows from the first that reaches below `from` to the last, top to bottom. Read from the end, where the
 * thread is, so a long chat costs no more than what is on screen.
 */
export function rowsBelow(content: HTMLElement, from: number): HTMLElement[] {
  const rows: HTMLElement[] = [];
  const all = elementsIn(content);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const rect = all[i].getBoundingClientRect();
    if (rect.height === 0) continue;
    if (rect.bottom < from) break;
    rows.push(all[i]);
  }
  return rows.reverse();
}

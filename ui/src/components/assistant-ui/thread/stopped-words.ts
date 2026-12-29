/**
 * The words of a stopped reply that had steps before them. While it runs they stand in one card with the steps; once
 * they are written down they have a card of their own and are drawn afresh there. The reader's anchor
 * (thread-navigation.ts) and the glide (row-glide.ts) tell by this that they are the same words.
 */
import type { GlidePiece } from "./glide-units";

/** On the body of a reply that was stopped. */
export const STOPPED_BODY = "data-stopped-body";

/** Whether `el` can be `gone` drawn afresh: the same tag, and words that start with its, which may have been a few short. */
export function continuesWords(el: Element, gone: Element): boolean {
  const words = gone.textContent?.trim();
  return Boolean(words) && el.tagName === gone.tagName && (el.textContent?.trim().startsWith(words!) ?? false);
}

/**
 * For each piece in the body of a stopped reply that has just come (`isNewRow`), the piece that left in the same change
 * and had its words. Only where one piece fits the other and no third fits either: any other piece is simply new.
 */
export function wordsTakenOver<Piece extends GlidePiece>(
  old: readonly Piece[],
  now: readonly Piece[],
  isNewRow: (row: HTMLElement) => boolean,
): Map<Piece, Piece> {
  const taken = new Map<Piece, Piece>();
  const came = now.filter((piece) => piece.part === "body" && isNewRow(piece.row) && piece.el.closest(`[${STOPPED_BODY}]`));
  if (came.length === 0) return taken;
  const kept = new Set(now.map((piece) => piece.el));
  const left = old.filter((piece) => piece.part === "body" && !kept.has(piece.el));
  for (const piece of came) {
    const fits = left.filter((was) => continuesWords(piece.el, was.el));
    if (fits.length !== 1) continue;
    if (came.filter((other) => continuesWords(other.el, fits[0].el)).length === 1) taken.set(piece, fits[0]);
  }
  return taken;
}

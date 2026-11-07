/**
 * A card's collapsed fields (`TextField.collapsed`, read by the canon's `readCollapsedFields`): each starts closed
 * behind a link inside the box of the one-line field before it, at the box's end, as a mail client's Cc and Bcc sit in
 * its To line (operator, 2026-11-07). A link goes once its field is open; the others stay in the box. A press on a link
 * opens its field and moves focus into it. A field that holds text starts open, and an opened
 * field stays open while the card is on the page, emptied or not, until its own × closes it again, which empties it
 * and puts its link back with focus on it (operator, 2026-11-07). Once the card is answered or read only, no link is
 * drawn and a field that holds no text stays closed. The surface holds which fields are open (UiSurface); outside
 * one, every field is drawn open.
 */
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { readCollapsedFields } from "../host/canon";

export type FieldLink = { id: string; label: string };

export type CollapsedFields = {
  /** The fields behind links in each field's box, by that field's id, in card order. */
  links: ReadonlyMap<string, readonly FieldLink[]>;
  /** The field each collapsed field's link sits in, by the collapsed field's id. */
  anchorOf: ReadonlyMap<string, string>;
  /** The fields opened so far. */
  open: ReadonlySet<string>;
  /** Opens a field; with `focus`, focus moves into it once it is drawn. */
  reveal: (id: string, focus: boolean) => void;
  /** Closes an opened field again; focus moves to its link once that is drawn. */
  hide: (id: string) => void;
  /** The field to take focus once it is drawn. */
  focus: { current: string | null };
};

export const CollapsedFieldsContext = createContext<CollapsedFields | null>(null);

/** The surface's side: the card's links and which fields are open, or null for a card with none. */
export function useCollapsedFieldsState(components: unknown): CollapsedFields | null {
  const links = useMemo(() => readCollapsedFields(components), [components]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const focus = useRef<string | null>(null);
  return useMemo(
    () =>
      links.size === 0
        ? null
        : {
            links,
            anchorOf: new Map(
              [...links].flatMap(([anchor, fields]) =>
                fields.map((field) => [field.id, anchor] as const),
              ),
            ),
            open,
            reveal: (id, moveFocus) => {
              if (moveFocus) focus.current = id;
              setOpen((now) => (now.has(id) ? now : new Set(now).add(id)));
            },
            hide: (id) => {
              setOpen((now) => {
                if (!now.has(id)) return now;
                const next = new Set(now);
                next.delete(id);
                return next;
              });
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>(`[data-field-link="${CSS.escape(id)}"]`)
                  ?.focus(),
              );
            },
            focus,
          },
    [links, open],
  );
}

/**
 * A field's side: whether it is drawn, and the links in its box still to press. `settled` is a card answered or read
 * only. Opening a field that holds text runs before the browser paints, so its link is never drawn for a frame.
 */
export function useCollapsedField(
  id: string,
  text: string,
  controlId: string,
  settled: boolean,
): { drawn: boolean; links: readonly FieldLink[]; hide?: () => void } {
  const fields = useContext(CollapsedFieldsContext);
  const anchor = fields?.links.has(id) ? id : fields?.anchorOf.get(id);
  const behind = anchor !== undefined && anchor !== id;
  const opened = fields?.open.has(id) === true;
  const drawn = !behind || text !== "" || (opened && !settled);
  useLayoutEffect(() => {
    if (behind && text !== "" && !opened) fields?.reveal(id, false);
  }, [behind, text, opened, fields, id]);
  useEffect(() => {
    if (!drawn || fields?.focus.current !== id) return;
    fields.focus.current = null;
    document.getElementById(controlId)?.focus();
  }, [drawn, fields, id, controlId]);
  if (settled || !fields || anchor === undefined) return { drawn, links: [] };
  // A field behind a link closes again with its ×: emptied first, so it is not opened again for holding text.
  const hide = behind ? () => fields.hide(id) : undefined;
  // The field the links sit in holds those whose fields are still closed.
  const group = anchor === id ? (fields.links.get(id) ?? []) : [];
  return { drawn, links: group.filter((field) => !fields.open.has(field.id)), hide };
}

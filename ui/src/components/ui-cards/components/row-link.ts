/**
 * A row, tile or item with one link opens it from anywhere on it (DECISIONS 90, lane cards-clickable-rows). The items
 * are a List's rows (a strip is a List too), a Grid's cells and the children of a Row or Column that are items (the
 * host says so: one component repeated per item, or two or more written out alike, all Cards or all of one shape): each
 * is its container's child element, a List's `li`. An item that carries exactly one
 * link, a Link's, opens it on a click anywhere on it, handed to that link, so it opens as the link does and as a Card's
 * page does (DECISIONS 74): through the host's opener when there is one, else https in a new tab that cannot reach
 * back and a path in Player One in this tab (`linkOpens`), and only an address the link policy allowed, since a refused one
 * draws no link. Nothing is added to the item: the keyboard reaches it through that same link (Enter is the link's,
 * Space does nothing), and a screen reader hears one link, named as it is. Under the pointer or the keyboard's focus
 * the item is marked `data-opens`, which the stylesheet gives the Card's cursor, lift and ring.
 *
 * What has a press of its own keeps it: the link itself or a second one, a button (the picture's opener, a disclosure's
 * toggle, a Button the rows are drawn inside), an input, a slider, anything focusable; a disclosure's body and the
 * picture stop their clicks themselves. An item with two links or none, an item whose Card opens its own page (that
 * link counts), an item whose one link is out of sight, an email, a phone number or has no words, a click with a
 * modifier key, one that ends a selection, one from a portal (the viewer) and a list inside an item to reorder open
 * nothing. Where a control around the list owns the press (a choice's row, a closed deck: the picture scope, Image.tsx)
 * there are no handlers at all, so a pick stays a pick. The link is looked for at the moment of the press, so one that a
 * later update adds or takes away is followed without the list drawing again.
 */
import { useContext, type MouseEvent, type SyntheticEvent } from "react";
import { PictureOpenContext } from "./Image";

/** What else has a press of its own inside an item: a field, its label, a slider (its track too), anything focusable. */
const OWN_PRESS = "input,select,textarea,label,.uc-slider,[tabindex],[contenteditable]";

/**
 * The child of `box` that `node` sits in; null outside it (a press in a portal reaches the box through React only), and
 * for a list inside an item to reorder, where a drop must never open a page.
 */
function itemOf(box: Element, node: EventTarget): Element | null {
  if (box.closest(".uc-sort-item")) return null;
  for (let at = node instanceof Element ? node : null; at && at !== box; at = at.parentElement) if (at.parentElement === box) return at;
  return null;
}

/**
 * The item's one link: its only link, when that is a Link's, with words, to a page (https) or a path in Player One, and in
 * sight (not under a disclosure, whose links are its own, or in a hidden tab panel). Null for none, for two or more, for
 * a Card's own page, and for an email or a phone number, which a tap on a row's words should never start.
 */
function linkOf(item: Element | null): HTMLAnchorElement | null {
  const links = item?.querySelectorAll<HTMLAnchorElement>("a[href]");
  const link = links?.length === 1 ? links[0] : null;
  const away = link?.closest(".uc-disc-body,[hidden],[inert]");
  return link?.matches(".uc-link") && /^(https:|\/)/.test(link.getAttribute("href")) && link.textContent.trim() && !(away && item.contains(away)) ? link : null;
}

/** True while the click handed to a link runs: the first container it passes on its way up lets nothing else hear it. */
let handing = false;

function mark(event: SyntheticEvent<HTMLElement>) {
  const item = itemOf(event.currentTarget, event.target);
  item?.toggleAttribute("data-opens", linkOf(item) !== null);
}

function open(event: MouseEvent<HTMLElement>) {
  if (handing) return event.stopPropagation();
  const target = event.target as Element;
  const item = itemOf(event.currentTarget, target);
  const link = linkOf(item);
  const own = target.closest(OWN_PRESS);
  // A link or button anywhere keeps its press, inside the item or around the whole list (a Button drawing rows); a click
  // with a modifier key is the browser's (a new tab, a selection), as on any words.
  if (!link || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  if (target.closest("a,button") || (own && item?.contains(own)) || window.getSelection()?.isCollapsed === false) return;
  event.stopPropagation();
  handing = true;
  try {
    link.click();
  } finally {
    handing = false;
  }
}

const HANDLERS = { onClick: open, onMouseOver: mark, onFocus: mark };

/** The handlers for a List's, a Grid's, or a Row's or Column's of items; none where a control around owns the press. */
export function useRowLinks(items = true): typeof HANDLERS | undefined {
  return useContext(PictureOpenContext) === "on" && items ? HANDLERS : undefined;
}

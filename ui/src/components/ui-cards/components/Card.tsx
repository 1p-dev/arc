/**
 * Card: the surface tier (contact shadow plus glow, 17 px squircle corners).
 * A Card inside another Card takes the inner tier (the lighter inset shadow
 * and the 12 px radius), so nested surfaces read as one layered object. A Card
 * that is an item of a List is a row of that list (`data-tier="row"`): the
 * inner tier's light surface, each row on its own, as the list recipes draw
 * their items (DECISIONS 44 and 46). A Card that is a cell of a Grid is a
 * tile (`data-tier="tile"`): the surface tier with a tile's tighter padding.
 * A tile that opens with its name on an overline is a stat tile, the demo's
 * figures, where a heading reads as the figure; any other keeps its Grid's
 * columns (Grid.tsx). A Card that is a deck's face (`data-tier="face"`) draws
 * no surface of its own: the face is the deck's card. The host renders the
 * card's `child` reference and hands it over under that name.
 *
 * A Card with an `href` opens that page as a whole (DECISIONS 74): a click on
 * the card, or Enter on it, opens the page as a Link would (a path in Player One in
 * the same tab, anything else in a new tab that cannot reach back). The
 * keyboard reaches it through a real link laid over the card, named by the
 * card's heading, which carries the focus ring; the pointer's click is
 * handled here and handed to that link, so the words stay selectable. What
 * inside has a press of its own keeps it: a picture opens the viewer, a Link
 * or a Button does its own thing, and selecting text opens nothing. Where a
 * control around the card owns the press (a choice's row, a closed deck, a
 * fanned card not yet opened) the href is ignored; the canon refuses a page
 * on a choice's option and on a card that holds an input (`checkCardLinks`).
 */
import { createContext, useContext, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { PictureOpenContext } from "./Image";
import { isAllowedLinkHref, isWorkspaceHref, linkOpens, workspaceHrefRoute, workspaceIdOfHref, WorkspaceLinkContext } from "./link-policy";
import { weightStyle, type ComponentProps } from "./types";

export interface CardProps {
  child?: ReactNode;
  /** The page the card is about: an allowed link (Link's allow-list), already resolved when it was bound. */
  href?: string;
}

const CardDepth = createContext(0);
const Listed = createContext<"list" | "grid" | "face" | false>(false);

/**
 * Marks what it wraps as the items of a List (a Card directly inside is a row card), the cells of a Grid (a tile) or a
 * deck's face (CardStack.tsx: the Card is the face itself and draws no surface of its own).
 */
export function Listing({ as, children }: { as: "list" | "grid" | "face"; children: ReactNode }) {
  return <Listed.Provider value={as}>{children}</Listed.Provider>;
}

/**
 * What has a press of its own inside a card: a Link, a Button, a picture's opener, a tab and a disclosure (buttons), a
 * sound's scrubber. A click on it is never the card's; the canon keeps every other input out of a card with a page.
 */
const OWN_PRESS = "a,button,input";

export default function Card({ child, children, href, accessibility, weight, density, openLink }: ComponentProps<CardProps>) {
  const depth = useContext(CardDepth);
  const listed = useContext(Listed);
  const wsHost = useContext(WorkspaceLinkContext);
  const box = useRef<HTMLElement>(null);
  const link = useRef<HTMLAnchorElement>(null);
  const address = typeof href === "string" ? href.trim() : "";
  const isWorkspace = isWorkspaceHref(address);
  const wsId = isWorkspace ? workspaceIdOfHref(address) : null;
  const wsAllowed = !isWorkspace || (wsId !== null && (!wsHost.canOpen || wsHost.canOpen(wsId)));
  const domHref = isWorkspace ? workspaceHrefRoute(address) : address;
  // Where a control around the card owns its presses (a choice's row, a closed deck, a fanned card), the card is no link.
  const linked = useContext(PictureOpenContext) === "on" && isAllowedLinkHref(address) && wsAllowed && Boolean(domHref);
  const label = accessibility?.label;

  // The link's name: the card's label, else its heading, else its address; read after each draw and again on focus, so
  // it follows a bound heading that changed under ui_update.
  const name = () => link.current?.setAttribute("aria-label", label || box.current?.querySelector("h1,h2,h3,h4,h5,h6")?.textContent || address);
  useLayoutEffect(name);

  /** A click on the card's own surface or words: hand it to the link, so it opens as the link would. */
  const onClick = (event: MouseEvent<HTMLElement>) => {
    const section = box.current;
    const target = event.target as Element;
    const own = target.closest?.(OWN_PRESS);
    // A press in a portal (the viewer, a deck's fan) reaches here through React only; a press of its own, or the click
    // that ends a drag over the card's words (a selection), opens nothing.
    if (!section?.contains(target) || (own && section.contains(own)) || window.getSelection()?.isCollapsed === false) return;
    event.stopPropagation();
    link.current?.click();
  };

  /** The link itself, on Enter or the click handed over above: nothing around the card hears it. */
  const opener = isWorkspace ? (wsHost.open ?? openLink) : openLink;
  const onLinkClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (!opener) return;
    event.preventDefault();
    opener(address);
  };
  const face = listed === "face";
  return (
    <CardDepth.Provider value={depth + 1}>
      <Listed.Provider value={false}>
        <section
          ref={box}
          className={face ? "uc-card-face" : "uc-card"}
          data-view="Card"
          data-tier={listed === "list" ? "row" : listed === "grid" ? "tile" : face ? "face" : depth > 0 ? "inner" : "surface"}
          data-density={density}
          style={weightStyle(weight)}
          aria-label={label}
          onClick={linked ? onClick : undefined}
        >
          {linked && domHref ? (
            <a
              ref={link}
              className="uc-card-link"
              href={domHref}
              {...(isWorkspace ? { target: "_blank", rel: "noopener noreferrer" } : linkOpens(address))}
              onClick={onLinkClick}
              onFocus={name}
            />
          ) : null}
          {child ?? children}
        </section>
      </Listed.Provider>
    </CardDepth.Provider>
  );
}

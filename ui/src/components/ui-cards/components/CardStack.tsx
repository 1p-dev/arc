import { Children, isValidElement, memo, type CSSProperties, type MouseEvent as Press, type PointerEvent as PointerPress, type ReactElement, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { motion } from "framer-motion";

import { DECK_MARKS } from "../host/canon";
import Button, { PlainButton } from "./Button";
import { Listing } from "./Card";
import { CardSummaryContext } from "./card-summary";
import { PicturesOpen } from "./Image";
import { lockScroll } from "./scroll-lock";
import { useHitAreas } from "./hit-areas";
import { type ActionRef, type CardState, childHost, type ComponentProps } from "./props-b";
import { ChromeIcon } from "./icons";
import { afterAnimations, EASE, SPRING_DECK, useReduce } from "./motion";
import Segmented from "./Segmented";

export type CardStackProps = {
  /** Whether a focused card offers Choose. */
  choose?: boolean;
  /** With choose, the chosen child's component id; on a deck that turns over, the person's marks by card (DECISIONS 88). */
  value?: string | Record<string, string> | null;
  onChange?: (value: string | Record<string, string>) => void;
  /** Emitted on Choose with the chosen id as `value` in its context; on a deck that turns over, its answer once every card is marked. */
  action?: ActionRef;
  /** The stack's name: in the deck's open control's name with the count ("Open 5 car sites in Germany, 5 cards"), and the fan's title. */
  label?: string;
  /** The other side of each card, in the children's order (DECISIONS 88): the deck turns over, card by card. */
  back?: ReactNode;
} & CardState;

const [KNEW, NOT_YET] = DECK_MARKS;

/** A turn's quarter: 150 ms, the eye's perspective in the transform itself, as `poseTransform` keeps its pose in one string. */
const quarter = (from: number, to: number): Keyframe[] => [{ transform: `perspective(900px) rotateY(${from}deg)` }, { transform: `perspective(900px) rotateY(${to}deg)` }];

/** The widest a flashcard opens: a card to turn over, not a page to read (DECISIONS 88). */
const FLIP_W = 420;
/** The widest a card of the strip is drawn on a phone or a narrow window: about a phone's column, a reading surface. */
const STRIP_W = 560;

/**
 * Under this width an opened deck is a strip, not a fan (DECISIONS 95): a fan of five or more cards ran past a 390 px
 * screen (twelve: eight cards outside, by up to 155 px), and one fitted in would be a pile. The fan's own phone
 * geometry (a step of 34 px) is gone with it.
 */
const PHONE = 700;

/**
 * What answers the arrows, Home and End itself: a field, a slider, a list, a group stepped by its arrows (roving.ts). The
 * strip does not step, nor a turned card take a mark, while one of these has the key; a press, a link or the card does.
 */
const OWN_KEYS =
  "input:not([type=checkbox]):not([type=button]):not([type=submit]):not([type=reset]),textarea,select,[contenteditable]:not([contenteditable=false]),[role=slider],[role=spinbutton],[role=radio],[role=tab],[role=option],[role=listbox],[role=menuitem],[role=combobox],[role=textbox],[role=grid],[role=gridcell],[role=treeitem]";

/** Every card of a strip a snap point again, after a swipe's window (CardStack below, live phone check D2). */
const openSnap = (strip: HTMLElement) => strip.querySelectorAll(":scope > [data-far]").forEach((card) => card.removeAttribute("data-far"));

type Item = { id: string; node: ReactNode };

/**
 * A card's name from its own words: its heading, else its first text. A face is drawn from any components, so it is read
 * from the deck's faces as drawn, at the press that opens the fan (no layout is read, only the words).
 */
function faceTitle(card: Element): string {
  const words = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const heading = words(card.querySelector("h1,h2,h3,h4,h5,h6"));
  if (heading) return heading;
  // The first words drawn, whole: the element holding the first text, since a line's words come in several pieces.
  // What the face itself hides is passed over; the deck's card is hidden whole (a picture of the deck), not its words.
  const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const line = node.parentElement;
    const hidden = line?.closest("[aria-hidden=true]") ?? null;
    if (node.textContent?.trim() && line && (hidden === card || !card.contains(hidden))) return words(line);
  }
  return "";
}

/**
 * A card of the deck: its picture with the item's details below it (DECISIONS 44). The width is fixed;
 * the height is the tallest face's own, up to CARD_H, so a deck of short faces is a short deck. Kept in
 * step with styles/components.css (`--uc-card-h`).
 */
const CARD_W = 240;
const CARD_H = 300;

/** The tallest face's natural height, up to CARD_H; nothing measured (no layout, as in a test) keeps CARD_H. */
function tallestFace(deck: HTMLElement | null): number {
  let tallest = 0;
  for (const card of deck?.querySelectorAll<HTMLElement>(".uc-rcard") ?? []) {
    const face = card.querySelector<HTMLElement>(".uc-rcard-face");
    if (!face) continue;
    const style = getComputedStyle(face);
    let height = (face.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
    height += Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    for (const after of [...card.children].filter((child) => child !== face)) height += (after as HTMLElement).offsetHeight;
    tallest = Math.max(tallest, height);
  }
  return tallest > 0 ? Math.min(CARD_H, Math.ceil(tallest)) : CARD_H;
}

function childId(child: ReactNode, i: number): string {
  if (isValidElement(child)) {
    const p = (child as ReactElement<{ id?: unknown }>).props;
    if (typeof p?.id === "string" && p.id) return p.id;
    if (child.key != null) return String(child.key).replace(/^\.\$/, "");
  }
  return `card-${i}`;
}

/**
 * The deepest pose the deck draws: each card past it lies under the last pose on its side, so a deck of any size is as
 * wide as six (343 px at the tallest face), inside a 390 phone's 358 px column. Each deeper pose turned and shifted a
 * little more without bound: ten flashcards spilled past the phone and twenty were 442 px (DECISIONS 88).
 */
const DEEPEST_POSE = 5;

/** The deck geometry, the single source of truth: the deck shows it and the fan returns to it. Depth 0 is the top card. */
function stackPose(depth: number): { r: number; x: number; y: number } {
  const known = [
    { r: 0, x: 0, y: 0 },
    { r: 3, x: 10, y: -1 },
    { r: -4, x: -10, y: 4 },
    { r: 7, x: 24, y: 9 },
    { r: -9, x: -26, y: 14 },
  ];
  const at = depth > DEEPEST_POSE ? DEEPEST_POSE - 1 + (depth % 2) : depth;
  if (at < known.length) return known[at];
  const sign = at % 2 ? 1 : -1;
  return { r: sign * (9 + (at - 4) * 2), x: sign * (26 + (at - 4) * 2), y: 14 + (at - 4) * 5 };
}

/**
 * How far the deck's turned and shifted cards reach past the top card's box,
 * from the same poses the deck draws: the stage holds exactly that, so the
 * deck is the card's own surface, sized to its content, never a deck floating
 * in an empty frame (DECISIONS 44).
 */
function deckSpill(n: number, cardH: number): { left: number; right: number; top: number; bottom: number } {
  const out = { left: 0, right: 0, top: 0, bottom: 0 };
  for (let depth = 0; depth < n; depth += 1) {
    const { r, x, y } = stackPose(depth);
    const turn = (Math.abs(r) * Math.PI) / 180;
    const halfW = (CARD_W / 2) * Math.cos(turn) + (cardH / 2) * Math.sin(turn);
    const halfH = (CARD_W / 2) * Math.sin(turn) + (cardH / 2) * Math.cos(turn);
    out.left = Math.max(out.left, halfW - CARD_W / 2 - x);
    out.right = Math.max(out.right, halfW - CARD_W / 2 + x);
    out.top = Math.max(out.top, halfH - cardH / 2 - y);
    out.bottom = Math.max(out.bottom, halfH - cardH / 2 + y);
  }
  return { left: Math.ceil(out.left), right: Math.ceil(out.right), top: Math.ceil(out.top), bottom: Math.ceil(out.bottom) };
}

type Pose = { x: number; y: number; rotate: number; zIndex: number };

/**
 * A pose as one transform string (DECISIONS 83). Motion hands a `transform` string to the browser, which runs the move
 * on the compositor; separate x, y and rotate values are interpolated on the main thread and the card is drawn again
 * every frame, so the open, the close and leafing cost a paint of every moving face per frame, which grew with the
 * number of cards. The string is the translate-then-rotate Motion built from those values, so a card at rest is where
 * it was.
 */
function poseTransform(x: number, y: number, rotate: number): string {
  return `translate(${x}px, ${y}px) rotate(${rotate}deg)`;
}

/**
 * A face's picture and the item's details. Memoised, so the fan's state changes (opening, landing, a face opened or put
 * back) draw the cards' shells again, not every face's content: a face is drawn again only when its own content or its
 * focus changes. A picture opens the lightbox, and a face's own page opens (DECISIONS 74), only on the opened card; on
 * the deck and a fanned face they are part of the card, whose press opens the fan or the card. On the closed deck the
 * face is `still`: inert, so a link or a button drawn on it is out of the tab order and takes no press, which goes to the
 * card under it and up to the deck.
 */
const FaceBody = memo(function FaceBody({ node, opened, still }: { node: ReactNode; opened: boolean; still?: boolean }) {
  return (
    <PicturesOpen value={opened ? "on" : "off"}>
      <div className="uc-rcard-face" {...(still ? { inert: "" } : {})}>
        <Listing as="face">{node}</Listing>
      </div>
    </PicturesOpen>
  );
});

/**
 * Children as a deck of cards that opens to a fullscreen fan. The deck is the
 * card's own surface, its stage exactly as large as the turned cards reach
 * (`deckSpill`), and each face draws its child in full under a fixed height,
 * the child's long lines clamped; the fan's focused card grows to show them
 * whole. The caption under the deck is the card's summary, or counts the cards; the label and the count name the
 * deck's open control to a screen reader, and the label titles the fan. The fan's
 * anchor animates from the deck's measured rect to the viewport centre and
 * back, with the deck's cards kept mounted underneath, so the return lands
 * exactly. Only transform and opacity move, the transform as one string the
 * browser runs on the compositor (DECISIONS 83); a card's shadow is static and
 * moves with it; the scrim fades; the scroll under the card is locked on its
 * own scrolling container with that container's gutter kept (scroll-lock.ts);
 * the scrim's backdrop blur is on only while the fan stands still (DECISIONS 87):
 * it arrives once the fan has landed and leaves before the cards move back;
 * Esc and blank space close (or drop a focused card first); focus is trapped
 * and returned; one 270 ms bounce-0 move with no stagger, whatever the count.
 * A focused card grows by real size into the reading surface (DECISIONS 54) and covers the fan at every width:
 * the other cards stay where they lie in the fan and fade out, out of the
 * tab order and the accessibility tree, until it is put back. Choose is the
 * small button; the chosen card is on top as the fan collapses.
 *
 * Under the phone breakpoint (`PHONE`) the opened deck is a strip instead (DECISIONS 95): every card a reading surface
 * one card wide in its own order, the next peeking, swiped by touch or stepped by the arrows under it and the keys, the
 * browser's scroll snapping to each card (no layout read while it moves: an IntersectionObserver says which card is in
 * place), the place and a flashcard deck's counts in the bar. It rises and fades in, and out, as one compositor move;
 * under reduced motion it neither rises nor slides between cards.
 */
export default function CardStack(props: ComponentProps<CardStackProps>) {
  const { id, choose, action, label, answered, busy, readOnly, children } = props;
  // The line under the stack is the card's summary when it has one (the demo's "5 results · Google search · 2 minutes
  // ago", its first part strong), else the count.
  const summary = useContext(CardSummaryContext);
  const reduce = useReduce();
  // Kept while the children are, so a memoised face is drawn again only when its own content changes.
  const items: Item[] = useMemo(() => Children.toArray(children).map((node, i) => ({ id: childId(node, i), node })), [children]);
  const n = items.length;
  const controlled = props.value !== undefined;
  const [inner, setInner] = useState<string | null>(null);
  const chosen = controlled ? (typeof props.value === "string" ? props.value : null) : inner;
  const locked = readOnly || answered !== undefined;
  // A deck that turns over (DECISIONS 88, 93): each card's back, one face mounted at a time; with an action the person
  // marks each card knew it or not yet, and once every card is marked the deck's answer sends the marks. Turning stays
  // once the card is answered; marking goes.
  const backs = useMemo(() => Children.toArray(props.back), [props.back]);
  const flip = backs.length > 0 && !choose;
  const marking = flip && action !== undefined && props.onChange !== undefined && !locked;
  const marks: Record<string, string> = flip && props.value && typeof props.value === "object" ? props.value : {};
  const tally = (mark: string) => items.filter((it) => marks[it.id] === mark).length;
  const knew = tally(KNEW);
  const notYet = tally(NOT_YET);
  const counts = `Knew ${knew} · Not yet ${notYet}`;
  // Every card marked: the deck shows its result, and only now the press that answers with the marks (DECISIONS 93).
  const ended = flip && knew + notYet === n;
  const [turned, setTurned] = useState(false);
  const turnedRef = useRef(false);
  turnedRef.current = turned;
  const flipBox = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const toDone = useRef(false);
  /** The first card after `from` (in the deck's order, wrapping) with no mark in `given`. */
  const unmarked = (given: Record<string, string>, from = -1): string | undefined =>
    items.map((_, i) => items[(from + 1 + i) % n]).find((it) => !given[it.id])?.id;

  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = open;
  // The fan built ahead of the click that shows it (`buildFan`): mounted and laid out, hidden until the click.
  const [built, setBuilt] = useState(false);
  const [view, setView] = useState<"fan" | "grid">("fan");
  const [focus, setFocus] = useState<string | null>(null);
  const [centred, setCentred] = useState(false);
  const [deckRect, setDeckRect] = useState<{ left: number; top: number } | null>(null);
  const [w, setW] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1024));
  const phone = w < PHONE;
  // The closed deck: its cards, a picture of the deck that takes the pointer's press (`deck`), and the control that opens
  // it for the keyboard and a screen reader, laid over the top card (`deckBtn`, where focus returns).
  const deck = useRef<HTMLDivElement>(null);
  const deckBtn = useRef<HTMLButtonElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  // The strip of a phone (DECISIONS 95): its scroller, and the card an arrow or a key sent it to, while it slides there.
  const stripRef = useRef<HTMLDivElement>(null);
  const heading = useRef<string | null>(null);
  // The fan's own controls (its bar, an opened card's marks and links) pressed on a touch screen, fitted as the card's are.
  useHitAreas(overlay, open);
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});
  /** Where a card takes keyboard focus: its open control, or the card itself (a phone's card that only shows). */
  const focusCard = (cardId: string | null | undefined) => {
    const card = cardId ? cardRefs.current[cardId] : null;
    (card?.querySelector<HTMLElement>(":scope > .uc-rcard-open") ?? card)?.focus({ preventScroll: true });
  };
  const closing = useRef(false);
  const centredRef = useRef(false);
  centredRef.current = centred;
  const openFrames = useRef<number[]>([]);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dropTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusRef = useRef<string | null>(null);
  focusRef.current = focus;
  /**
   * The scrim's backdrop blur (DECISIONS 87). It is drawn again on every frame anything moves over it, 35 to 60 ms a
   * frame without a GPU, which dropped about 20 frames of every open at any count (lane cards-fan-motion). So it is on
   * only while the fan stands still: the tint fades in with the move and the blur arrives once the fan has landed; on
   * the close the blur leaves first and the cards move once it has gone. The stylesheet runs both as a transition, and
   * the look at rest is the same scrim as before. Under reduced motion it comes and goes with the tint, at once.
   */
  const [blurred, setBlurred] = useState(false);
  const blurredRef = useRef(false);
  blurredRef.current = blurred;
  const scrim = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  // Which close a blur that has gone belongs to: a late report from an earlier close moves nothing.
  const closeRun = useRef(0);

  // The deck hugs its faces: measured once drawn, again whenever a face's height changes after that, and at the press
  // that opens the fan (`measure`). A face changes after it is drawn when a font comes in or a picture takes its size or
  // fails and leaves its row (a favicon that failed after the first measure kept the deck 3 px too tall until the first
  // open, lane cards-fan-motion-2): an observer on each face's content sees it, and the deck takes the new height before
  // that frame paints. Not while the fan is open: the deck is hidden under it, and the read of layout would land in the
  // fan's own frames, once per card on every state change of the open, the leafing and the close (DECISIONS 83).
  const [cardH, setCardH] = useState(CARD_H);
  useLayoutEffect(() => {
    if (open) return;
    const cards = deck.current;
    const measure = () => setCardH(tallestFace(cards));
    measure();
    if (!cards || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => flushSync(measure));
    // What tallestFace adds up: each face's content, and whatever the card holds beside its face (the Chosen tag).
    for (const card of cards.querySelectorAll(".uc-rcard")) {
      for (const part of card.children) observer.observe(part.classList.contains("uc-rcard-face") ? (part.firstElementChild ?? part) : part);
    }
    return () => observer.disconnect();
  }, [open, items, chosen]);

  useEffect(() => {
    const f = () => setW(window.innerWidth);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);

  // The opened card is as wide as the chat column the deck sits in (DECISIONS 54), measured when the fan opens.
  const [openW, setOpenW] = useState(CARD_W);
  // Each card's name from its face (`faceTitle`), read with the deck's faces at the press that opens the fan.
  const [titles, setTitles] = useState<Record<string, string>>({});
  const deckOrder = useRef<Item[]>([]);
  const measure = () => {
    // Read in the press, before anything is drawn for the fan: the deck's faces as they are now, so the fan's cards are
    // as tall as the deck's (a face that changed size since the last measure, such as a picture that settled, is caught).
    setCardH(tallestFace(deck.current));
    const named: Record<string, string> = {};
    deck.current?.querySelectorAll(":scope > .uc-rcard").forEach((card, i) => {
      const it = deckOrder.current[i];
      if (it) named[it.id] = faceTitle(card);
    });
    setTitles(named);
    const r = deck.current?.getBoundingClientRect();
    if (r) setDeckRect({ left: r.left, top: r.top });
    const column = deck.current?.closest(".uc-mount") ?? deck.current?.parentElement?.parentElement;
    const width = column ? Math.round(column.getBoundingClientRect().width) : CARD_W;
    setOpenW(Math.max(CARD_W, Math.min(width, window.innerWidth - 24)));
  };
  /**
   * The fan's faces are built on the press's pointer-down, hidden, while the button is still held, so the click only
   * has to show them (DECISIONS 83, lane cards-fan-motion-2): building every face (each card's own views) was most of
   * the time from the click to the fan's first frame. A press that does not end in the click (released off the deck,
   * a touch that became a scroll) drops what it built. Enter and Space have no pointer-down and build in the click.
   * Not a transition: one interrupted by the click was thrown away and built again in it, so on a slow phone, whose
   * build outlasts a tap, the click paid the whole build as before.
   */
  const buildFan = (e: PointerPress) => {
    if (open || built || n === 0 || !e.isPrimary || e.button !== 0) return;
    if (dropTimer.current) clearTimeout(dropTimer.current);
    measure();
    closing.current = false;
    setView("fan");
    setCentred(false);
    setBuilt(true);
    const end = (event: Event) => {
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      const drop = () => {
        dropTimer.current = null;
        if (!openRef.current) setBuilt(false);
      };
      // A release on the deck is followed by the click that shows the fan; a release off it, or a touch that became a
      // scroll, is not. A click that never comes (a long press) drops it a moment later.
      if (event.type === "pointercancel" || !deck.current?.contains(event.target as Node)) drop();
      else dropTimer.current = setTimeout(drop, 1000);
    };
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
  };
  const openDeck = () => {
    if (n === 0) return;
    if (dropTimer.current) clearTimeout(dropTimer.current);
    dropTimer.current = null;
    measure();
    closing.current = false;
    setView("fan");
    setCentred(false);
    // A deck that turns over opens straight onto the first card not marked yet, in the one move to the fan; a phone's
    // strip opens on a card too, the chosen one or the first.
    if (flip) {
      setTurned(false);
      setFocus(unmarked(marks) ?? items[0].id);
    } else if (phone) setFocus(chosen ?? items[0].id);
    openRef.current = true;
    setOpen(true);
    const first = requestAnimationFrame(() => {
      const second = requestAnimationFrame(() => {
        openFrames.current = [];
        setCentred(true);
      });
      openFrames.current = [second];
    });
    openFrames.current = [first];
  };
  const closeNow = useCallback(() => {
    for (const f of openFrames.current) cancelAnimationFrame(f);
    openFrames.current = [];
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    if (dropTimer.current) clearTimeout(dropTimer.current);
    dropTimer.current = null;
    closing.current = false;
    setFocus(null);
    setCentred(false);
    setBlurred(false);
    openRef.current = false;
    setOpen(false);
    setBuilt(false);
  }, []);
  const close = useCallback(() => {
    if (!centredRef.current) {
      // Closed before the fan landed: nothing has moved, so nothing needs to travel back.
      closeNow();
      return;
    }
    if (closing.current) return;
    closing.current = true;
    const run = ++closeRun.current;
    // The anchor reports when it has landed; a return that never reports (a hidden tab, a stopped frame loop) still
    // closes, and so does a blur that never reports it has gone.
    const giveUp = (ms: number) => {
      if (closeTimer.current) clearTimeout(closeTimer.current);
      closeTimer.current = setTimeout(closeNow, ms);
    };
    const current = () => closing.current && closeRun.current === run;
    // The cards travel back, an opened one with them, once the blur has left: no frame blurs while they move.
    const back = () => {
      if (!current()) return;
      // A strip leaves with its card in place; the fan puts an opened card back with the rest.
      if (!stripRef.current) setFocus(null);
      setCentred(false);
      giveUp(reduce ? 50 : 800);
    };
    // Before the blur has come there is nothing to wait for: an open still in flight turns straight back.
    if (reduce || !blurredRef.current) return back();
    giveUp(1000);
    // A card still moving (one opened a moment ago) lands first; then the blur leaves, and then the cards go back.
    afterAnimations(
      stripRef.current ?? stage.current,
      () => {
        if (!current()) return;
        flushSync(() => setBlurred(false));
        afterAnimations(scrim.current, back, { transitions: true });
      },
      { subtree: true },
    );
  }, [closeNow, reduce]);
  const onAnchorSettled = () => {
    if (closing.current && !centredRef.current) closeNow();
    // Landed: the blur arrives once every card has, over a fan that stands still.
    else if (!reduce && centredRef.current && !closing.current) {
      afterAnimations(stripRef.current ?? stage.current, () => {
        if (centredRef.current && !closing.current) setBlurred(true);
      }, { subtree: true });
    }
  };
  useEffect(() => () => closeNow(), [closeNow]);
  const closeCurrent = useCallback(() => {
    if (view === "grid") closeNow();
    else close();
  }, [view, close, closeNow]);

  // The scroll under the card is locked in the same commit that opens and closes the overlay (scroll-lock.ts).
  useLayoutEffect(() => {
    if (!open) return;
    const release = lockScroll(deck.current);
    document.documentElement.setAttribute("data-uc-lock", "true");
    return () => {
      release();
      document.documentElement.removeAttribute("data-uc-lock");
    };
  }, [open]);

  // The strip's card in place, before the strip is first drawn (no slide from the first card): its snap place, read from
  // the layout once, as the deck opens or the grid gives way to the strip.
  const stripLaid = phone && view === "fan";
  const stripShown = open && stripLaid;
  useLayoutEffect(() => {
    const box = stripRef.current;
    const card = focusRef.current ? cardRefs.current[focusRef.current] : null;
    if (!stripShown || !box || !card) return;
    heading.current = null;
    box.scrollLeft = card.offsetLeft - (box.clientWidth - card.offsetWidth) / 2;
  }, [stripShown]);
  // Which card a swipe has brought into place: the one that shows most, once more than half of it shows, as the browser's
  // observer reports it. Nothing here reads the layout, so a swipe and the snap after it run on the compositor alone
  // (DECISIONS 83). A card an arrow or a key sent the strip to keeps the place until it has arrived.
  useEffect(() => {
    const box = stripRef.current;
    if (!stripShown || !box || typeof IntersectionObserver === "undefined") return;
    const ids = new Map<Element, string>();
    const shown = new Map<string, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const cardId = ids.get(entry.target);
          if (cardId) shown.set(cardId, entry.intersectionRatio);
        }
        if (heading.current) {
          // Arrived: the card is in place already.
          if ((shown.get(heading.current) ?? 0) >= 0.99) heading.current = null;
          return;
        }
        let most = 0.5;
        let best: string | null = null;
        for (const [cardId, ratio] of shown) {
          if (ratio > most) [best, most] = [cardId, ratio];
        }
        if (best && best !== focusRef.current) {
          setTurned(false);
          setFocus(best);
          // Keyboard focus on the card that left goes with the card that came (it is out of reach once it has gone).
          if (box.contains(document.activeElement)) focusCard(best);
        }
      },
      { root: box, threshold: [0, 0.25, 0.5, 0.75, 0.99, 1] },
    );
    for (const it of items) {
      const card = cardRefs.current[it.id];
      if (!card) continue;
      ids.set(card, it.id);
      observer.observe(card);
    }
    return () => observer.disconnect();
  }, [stripShown, items]);
  // One card a swipe, from any state (live phone check D2). Chrome passes a `scroll-snap-stop: always` card when a fling
  // sets off within about a frame's travel of it: a plain page with the strip's CSS moved two cards on a swipe of 82% of
  // the screen, mai's heavier page on one of 70%. So from a finger's touch until its fling has come to rest, only the
  // card in place and its two neighbours are snap points (`data-far` on the rest, components.css), and the browser's own
  // snap cannot land further. Written on the cards at the touch from the place the deck already holds: no layout read,
  // no render, nothing done while the strip moves.
  useEffect(() => {
    const box = stripRef.current;
    if (!stripShown || !box) return;
    let down = false;
    const touch = () => {
      down = true;
      const at = items.findIndex((it) => it.id === focusRef.current);
      if (at < 0) return;
      items.forEach((it, i) => cardRefs.current[it.id]?.toggleAttribute("data-far", Math.abs(i - at) > 1));
    };
    const lift = () => {
      down = false;
    };
    // At rest after the finger has gone (a scroll that ends under the finger is not the fling's end).
    const rest = () => {
      if (!down) openSnap(box);
    };
    box.addEventListener("touchstart", touch, { passive: true });
    box.addEventListener("touchend", lift, { passive: true });
    box.addEventListener("touchcancel", lift, { passive: true });
    box.addEventListener("scrollend", rest);
    return () => {
      box.removeEventListener("touchstart", touch);
      box.removeEventListener("touchend", lift);
      box.removeEventListener("touchcancel", lift);
      box.removeEventListener("scrollend", rest);
    };
  }, [stripShown, items]);

  // Escape, the focus trap, and the first focus once the fan has landed.
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // On its way out: nothing else moves until the cards have gone back.
        if (closing.current) return;
        if (focusRef.current && !stripRef.current) {
          setFocus(null);
          setTurned(false);
        } else closeCurrent();
      } else if (/^(Arrow(Left|Right)|Home|End)$/.test(e.key) && (e.defaultPrevented || (e.target instanceof Element && e.target.closest(OWN_KEYS)))) {
        // The control's own key (a slider's step, a caret, a group's next item): the deck leaves it to the control.
        return;
      } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && turnedRef.current && markRef.current) {
        // A turned card is marked from the keyboard: Not yet on the left, Knew it on the right, as the buttons sit.
        e.preventDefault();
        markRef.current(e.key === "ArrowRight" ? KNEW : NOT_YET);
      } else if (stripRef.current && !closing.current && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End")) {
        // The strip steps a card with the arrows, to its ends with Home and End, and keyboard focus goes with the card.
        e.preventDefault();
        const at = items.findIndex((it) => it.id === focusRef.current);
        stepRef.current?.(e.key === "Home" ? 0 : e.key === "End" ? n - 1 : at + (e.key === "ArrowRight" ? 1 : -1), true);
      } else if (e.key === "Tab" && overlay.current) {
        const nodes = Array.from(overlay.current.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]')).filter((node) => node.tabIndex >= 0 && !node.closest("[inert]"));
        if (!nodes.length) return;
        const i = nodes.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          nodes[nodes.length - 1].focus();
        } else if (!e.shiftKey && i === nodes.length - 1) {
          e.preventDefault();
          nodes[0].focus();
        }
      }
    };
    window.addEventListener("keydown", k);
    const top = focusRef.current ?? items[items.length - 1]?.id;
    const t = setTimeout(() => {
      if (overlay.current?.contains(document.activeElement) !== true) focusCard(top);
    }, 420);
    return () => {
      window.removeEventListener("keydown", k);
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, closeCurrent]);

  // Focus returns to the deck when the fan has gone, or to the deck's answer once the last card has been marked.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) (toDone.current ? foot.current?.querySelector<HTMLElement>('[data-view="Button"]') : deckBtn.current)?.focus({ preventScroll: true });
    toDone.current = false;
    wasOpen.current = open;
  }, [open]);

  /**
   * Turns the opened card over: two quarter-turns of the card, its face and its height swapped while it is edge-on, so one
   * face is ever in the page. Web Animations of transform alone, run by the compositor: the first holds the card edge-on
   * until the second takes over, and the second leaves nothing on it at rest. Under reduced motion, or with no Web
   * Animations, the face swaps at once.
   */
  const turnCard = async () => {
    const el = flipBox.current;
    if (reduce || !el || typeof el.animate !== "function") {
      setTurned((was) => !was);
      return;
    }
    const away = el.animate(quarter(0, 90), { duration: 150, easing: "ease-in", fill: "forwards" });
    await away.finished.catch(() => undefined);
    flushSync(() => setTurned((was) => !was));
    const back = el.animate(quarter(-90, 0), { duration: 150, easing: "ease-out" });
    away.cancel();
    await back.finished.catch(() => undefined);
  };
  /**
   * The strip brings a card into place (DECISIONS 95): the scroll to its snap place, smooth unless motion is reduced, read
   * from the layout once, at the press, never while it moves; the place in the bar goes there at once and keeps to it
   * while the strip slides past the cards between (`heading`, which the observer below clears on arrival).
   */
  const goTo = (cardId: string, withFocus = false) => {
    const box = stripRef.current;
    const card = cardRefs.current[cardId];
    if (!box || !card) return;
    if (cardId !== focusRef.current) {
      heading.current = cardId;
      setTurned(false);
      setFocus(cardId);
      focusRef.current = cardId;
    }
    // Every card a snap point again first: a card a tap left out of the swipe's window would not hold the strip.
    openSnap(box);
    const left = card.offsetLeft - (box.clientWidth - card.offsetWidth) / 2;
    if (typeof box.scrollTo === "function") box.scrollTo({ left, behavior: reduce ? "instant" : "smooth" });
    else box.scrollLeft = left;
    if (withFocus) focusCard(cardId);
  };
  /** One card along, or to a card by its place; nothing past either end. */
  const step = (to: number, withFocus = false) => {
    const target = items[Math.max(0, Math.min(n - 1, to))];
    if (target && target.id !== focusRef.current) goTo(target.id, withFocus);
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  /**
   * A mark on the opened card: it goes back to the fan with its dot as the next unmarked card opens, and keyboard focus
   * goes with it; after the last, Done (the fan's close puts focus there). The pressed button leaves with the turned
   * side, so focus left on it fell to the page after every mark (live check 2026-10-12, fault 6).
   */
  const markCard = (mark: string) => {
    const id = focusRef.current;
    if (!marking || !id) return;
    const next = { ...marks, [id]: mark };
    props.onChange?.(next);
    setTurned(false);
    const following = unmarked(next, items.findIndex((it) => it.id === id));
    if (following && stripRef.current) goTo(following, true);
    else if (following) {
      setFocus(following);
      requestAnimationFrame(() => focusCard(following));
    } else {
      toDone.current = true;
      close();
    }
  };
  const markRef = useRef<((mark: string) => void) | null>(null);
  markRef.current = marking ? markCard : null;
  /**
   * Start over (DECISIONS 93): every mark cleared, back to the first card, front up. An answered deck is opened again
   * through the chat's reopen (the answered tag's round x) carrying its marks cleared, which the runtime writes into the
   * stored card in the same move: clearing them only here, once it was open, left the old round's marks in the record,
   * so a reload drew the old result with a live go-again (live check 2026-10-12, fault 1).
   */
  const startOver = () => {
    if (!marking) {
      props.reopen?.({});
      return;
    }
    props.onChange?.({});
    setTurned(false);
    if (open && stripRef.current) goTo(items[0].id);
    else if (open) setFocus(items[0].id);
    // The press leaves with the marks: focus goes to the first card, or to the deck.
    requestAnimationFrame(() => (open ? focusCard(items[0].id) : deckBtn.current?.focus({ preventScroll: true })));
  };
  // Small and quiet, under the deck beside the counts or the result, and in the fan's bar.
  const restartButton = knew + notYet > 0 && (marking || props.reopen) ? <PlainButton className="uc-restart" label="Start over" variant="borderless" size="sm" onClick={startOver} /> : null;

  const orderFor = (c: string | null): Item[] => (c && items.some((it) => it.id === c) ? [...items.filter((it) => it.id !== c), items.find((it) => it.id === c)!] : items);
  const pickCard = (it: Item) => {
    if (!controlled) setInner(it.id);
    props.onChange?.(it.id);
    if (action) props.onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: it.id } });
    // Closed in the press, so the card under the button (the press reaches it next) is not put back on its own: the
    // close sends the opened card back with the rest, once the blur has left.
    close();
  };

  const viewH = typeof window !== "undefined" ? window.innerHeight : 800;
  const centreY = Math.round(Math.max(0, viewH / 2 - cardH / 2));
  // The opened card: the chat column's width, a reading surface (DECISIONS 54); a flashcard opens no wider than a card.
  const faceW = flip ? Math.min(openW, FLIP_W) : openW;
  // The fan is drawn at and over the phone breakpoint only; under it the deck opens as a strip (DECISIONS 95).
  let spread = Math.min(170, (w - 300) / Math.max(n - 1, 1));
  // A desktop fan keeps every card inside the viewport, 12 px from each edge (live check 2026-10-12, R19: twelve tall
  // faces reached past the right edge at 1280, and past the bottom at 1280 by 720). Each card's turned box, at its tilt
  // of 6 degrees a step out, bounds the step across and the drop that grows with the square of the step.
  let drop = 9;
  for (let i = 0; i < n; i += 1) {
    const k = Math.abs(i - (n - 1) / 2);
    const turn = (k * Math.PI) / 30;
    if (!k) continue;
    spread = Math.min(spread, Math.max(0, (w / 2 - 12 - (CARD_W / 2) * Math.cos(turn) - (cardH / 2) * Math.sin(turn)) / k));
    drop = Math.min(drop, Math.max(0, (viewH - 12 - centreY - cardH / 2 - (CARD_W / 2) * Math.sin(turn) - (cardH / 2) * Math.cos(turn)) / (k * k)));
  }
  const fanPos = (i: number, ord: Item[]): Pose => {
    const k = i - (n - 1) / 2;
    // The opened card: centred at the column's width, its top a little under the bar, never scaled, over every other.
    // The others keep their places in the fan, hidden under it (`covered` below), so nothing else moves.
    if (focus && ord[i].id === focus) return { x: -Math.round((faceW - CARD_W) / 2), y: Math.round(72 - centreY), rotate: 0, zIndex: 20 + n };
    return { x: k * spread, y: k * k * drop, rotate: k * 6, zIndex: 10 + i };
  };
  const t = reduce ? { duration: 0 } : SPRING_DECK;
  // A covered card fades rather than springs (opacity never springs): out as the opened card grows, back as it returns.
  const fade = { ...t, opacity: { duration: reduce ? 0 : 0.18, ease: EASE } };
  const shadow = "var(--uc-sh-raised)";
  const shadowLift = "var(--uc-sh-floating)";
  // On top of the deck: the chosen card, or on a deck that turns over the card to study next, the first not marked
  // (DECISIONS 93), so the card a tap opens is the one the deck shows.
  const ord = orderFor(flip ? (unmarked(marks) ?? null) : chosen);
  deckOrder.current = ord;
  // The fan keeps the order it was laid out in while it closes: Choose puts the chosen card on top of the deck as the
  // cards go back, and moves none of them to another place in the fan while the blur leaves (DECISIONS 87). A deck that
  // turns over lays its fan out in the cards' own order.
  const laidOut = useRef(ord);
  if (!closing.current) laidOut.current = ord;
  const fanOrd = flip ? items : centred ? laidOut.current : ord;
  const chosenItem = items.find((it) => it.id === chosen);
  const titleId = `${id}-fan-title`;
  // Whole pixels, so a card at rest in the fan, and the opened card, never sits its text on a fraction.
  const centre = { x: Math.round(Math.max(0, (w - CARD_W) / 2)), y: centreY };
  const spill = deckSpill(n, cardH);
  const sized = { "--uc-card-h": `${cardH}px` } as CSSProperties;
  // The deck's count, in its open control's name after the deck's own (a label that is the count is said once).
  const count = `${n} card${n === 1 ? "" : "s"}`;

  // A press on a card in the fan or the grid opens it, or puts the opened card back; Enter and Space reach it from the
  // card's open control, whose click comes up to the card. A key on what the opened card holds (its links, its page) is
  // that control's, not the fan's.
  const pressCard = (cardId: string) => (e: Press) => {
    e.stopPropagation();
    if (closing.current) return;
    // The opened card of a deck that turns over is turned by its press; another card opens it.
    if (flip && focus === cardId) void turnCard();
    else {
      setTurned(false);
      setFocus(focus === cardId ? null : cardId);
    }
  };

  /** A card's place, the name of the group it is: and on a deck that is marked, its mark. */
  const place = (it: Item, i = items.indexOf(it)) => `Card ${i + 1} of ${n}${marks[it.id] ? `, ${marks[it.id] === KNEW ? "knew it" : "not yet"}` : ""}`;
  /**
   * A card's open control: a button laid over the card and named by the card's own words (its heading, else its first
   * text), pressed while the card is open (or, on a deck that turns over, turned); the opened one says it turns. A card
   * is a group, so a link, a picture or Choose on it sits beside this button rather than inside it (dev-skills/accessibility).
   * A press goes through it to the card, which takes the pointer as it always did.
   */
  const opener = (it: Item, pressed: boolean, reach: number) => (
    <button
      type="button"
      className="uc-rcard-open"
      tabIndex={reach}
      aria-pressed={pressed ? "true" : "false"}
      aria-label={`${titles[it.id] || place(it)}${flip && focus === it.id ? ", press to turn over" : ""}`}
    />
  );

  // A card's face: on the deck never opened; in the fan or the grid, opened when it is the focused card. A deck that turns
  // over draws one side of the opened card in a box that turns whole, the card's surface with it: the back once it is
  // turned, its words said politely as it turns, and once turned the two marks under it.
  const dot = (it: Item) => (marks[it.id] ? <span className="uc-rcard-dot uc-round" data-mark={marks[it.id]} aria-hidden="true" /> : null);
  /**
   * The back's two marks (DECISIONS 96): a cross (not yet) and a tick (knew it), each in a 44 px circle in the cards' red
   * and green, in the order the arrow keys mark them, each word under its icon. The words stay: the cross alone is the
   * glyph of the fan's own Close, a bar above it, and read as one at a glance (planning/ui-cards/lanes/phone-deck.md).
   * The button is the circle and its word, so a finger's press is never under 44 px.
   */
  const markButtons = (
    <div className="uc-rcard-actions uc-marks">
      <PlainButton className="uc-mark" tone="danger" onClick={(e) => (e.stopPropagation(), markCard(NOT_YET))}>
        <span className="uc-mark-icon uc-round">
          <ChromeIcon name="x" />
        </span>
        <span className="uc-mark-label">Not yet</span>
      </PlainButton>
      <PlainButton className="uc-mark" tone="success" onClick={(e) => (e.stopPropagation(), markCard(KNEW))}>
        <span className="uc-mark-icon uc-round">
          <ChromeIcon name="check" />
        </span>
        <span className="uc-mark-label">Knew it</span>
      </PlainButton>
    </div>
  );
  /** A flashcard drawn opened: one side in a box that turns whole, the back and its marks once the card in hand is turned. */
  const turnFace = (it: Item, inHand: boolean) => (
    <div ref={inHand ? flipBox : undefined} className="uc-rcard-turn">
      <div className="uc-rcard-side" aria-live={inHand ? "polite" : undefined}>
        <FaceBody node={inHand && turned ? backs[items.indexOf(it)] : it.node} opened />
      </div>
      {dot(it)}
      {inHand && turned && marking ? markButtons : null}
    </div>
  );
  const face = (it: Item, focused = false, still = false) =>
    flip && focused ? (
      turnFace(it, true)
    ) : (
    <>
      <FaceBody node={it.node} opened={focused} still={still} />
      {dot(it)}
      {chosen === it.id ? (
        <span className="uc-answered uc-rcard-chosen">
          <ChromeIcon name="check" size="sm" />
          Chosen
        </span>
      ) : null}
      {focused && choose && !locked ? (
        <div className="uc-rcard-actions">
          <Button
            {...childHost(props, `${it.id}-choose`)}
            variant="primary"
            label="Choose"
            busy={busy && chosen === it.id}
            action={action ?? { event: { name: "choose" } }}
            onAction={() => pickCard(it)}
          />
        </div>
      ) : null}
    </>
  );

  return (
    <div className="uc-stack" style={sized}>
      <div className="uc-deck-stage" style={{ padding: `${spill.top}px ${spill.right}px ${spill.bottom}px ${spill.left}px` }}>
        {/* The closed deck (dev-skills/accessibility): its cards are a picture, hidden from the tree, their faces inert
            (nothing on them takes focus or a press of its own), so a link or a button on a face is never inside a
            button. The pointer presses the cards, the turned ones past the top card included, and the deck builds the
            fan on the pointer-down and opens it on the click (`buildFan`, `openDeck`). The control that opens it is its
            own empty button, named for the deck and its count, laid over the top card above every card: a press there
            is its own, and its click, the pointer's or the keyboard's, comes up to the deck. */}
        <div ref={deck} className="uc-deck" onPointerDown={buildFan} onClick={openDeck}>
          <button
            ref={deckBtn}
            type="button"
            className="uc-deck-open"
            style={{ zIndex: n }}
            aria-label={`Open ${label && label !== count ? `${label}, ` : ""}${count}`}
            aria-expanded={open ? "true" : "false"}
            aria-haspopup="dialog"
          />
          {ord.map((it, i) => {
            const s = stackPose(n - 1 - i);
            return (
              <motion.div
                key={it.id}
                className="uc-rcard"
                aria-hidden="true"
                // A flashcard under the top one is a plain edge: nothing of its own shows (DECISIONS 93).
                data-flip={flip ? "" : undefined}
                data-behind={flip && i < n - 1 ? "" : undefined}
                style={{ zIndex: i, borderRadius: 20, boxShadow: chosen === it.id ? `${shadow}, var(--uc-sel-ring)` : shadow, visibility: open ? "hidden" : undefined }}
                initial={false}
                animate={{ transform: poseTransform(s.x, s.y, s.r) }}
                // Under the fan, a mark that brings the next card to the top moves the hidden deck at once.
                transition={flip && open ? { duration: 0 } : t}
              >
                {face(it, false, true)}
              </motion.div>
            );
          })}
        </div>
      </div>
      <p className="uc-deck-caption" style={{ width: CARD_W + spill.left + spill.right }}>
        {chosenItem ? (
          <>
            <b>Chosen:</b> card {items.indexOf(chosenItem) + 1} of {n}
          </>
        ) : summary ? (
          <>
            <b>{summary.split(" · ")[0]}</b>
            {summary.split(" · ").slice(1).map((part) => ` · ${part}`)}
          </>
        ) : (
          <b>{n} cards</b>
        )}
      </p>
      {flip && action ? (
        // The selection footer of a deck that is marked (DECISIONS 28, 88, 93): the counts as the person goes; once every
        // card is marked the result, and only then the press that answers with the marks, a go-again when some were
        // missed; Start over once a card is marked, on an answered deck through the chat's reopen.
        <div className="uc-foot" ref={foot}>
          <span className="uc-foot-text">
            <span>{ended ? `Knew ${knew} of ${n}` : knew + notYet > 0 ? `${counts} · ${n - knew - notYet} to go` : `${n} to go`}</span>
            {restartButton}
          </span>
          <span className="uc-foot-actions">
            {ended || answered !== undefined ? (
              <Button {...childHost(props, "done")} variant="primary" label={notYet ? `Go again on the ${notYet} I missed` : "Done"} busy={busy} action={action} onAction={props.onAction} />
            ) : null}
          </span>
        </div>
      ) : null}
      {(open || built) && typeof document !== "undefined"
        ? createPortal(
            <div
              className="ui-card uc-overlay"
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              ref={overlay}
              data-view={view}
              data-layout={stripLaid ? "strip" : undefined}
              data-flip={flip ? "" : undefined}
              // Built ahead of the click: laid out where the deck is, but neither drawn, nor hit, nor in the accessibility tree.
              style={open ? sized : { ...sized, visibility: "hidden" }}
            >
              <motion.div
                ref={scrim}
                className="uc-overlay-scrim"
                data-blur={(reduce ? centred : blurred) ? "on" : undefined}
                onClick={() => (focus && !closing.current && !stripLaid ? setFocus(null) : closeCurrent())}
                initial={{ opacity: 0 }}
                animate={{ opacity: centred ? 1 : 0 }}
                transition={{ duration: reduce ? 0 : 0.22 }}
              />
              <motion.div className="uc-overlay-bar" initial={{ opacity: 0 }} animate={{ opacity: centred ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.18 }}>
                <span className="uc-overlay-title" id={titleId}>
                  {label ?? `${n} cards`}
                </span>
                <span className="uc-overlay-tools">
                  {flip || stripLaid ? (
                    // The place, and a flashcard deck's counts; on a phone's strip a screen reader hears the place change.
                    <span className="uc-overlay-count uc-tnum" aria-live={stripLaid ? "polite" : undefined}>
                      {focus ? `${items.findIndex((it) => it.id === focus) + 1} / ${n}` : ""}
                      {flip ? (
                        <span className="uc-overlay-counts">
                          {focus ? " · " : ""}
                          {counts}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                  {flip ? (
                    // On a phone the words give way to the cards' own dots, each with its count (components.css).
                    <span className="uc-overlay-tally uc-tnum" aria-hidden="true">
                      <span data-mark={KNEW}>{knew}</span>
                      <span data-mark={NOT_YET}>{notYet}</span>
                    </span>
                  ) : null}
                  {marking ? restartButton : null}
                  <Segmented
                    label="View"
                    value={view}
                    onChange={(v) => {
                      // Back from the grid a phone's strip opens on the card it last had in place, or the first.
                      setFocus(phone && v === "fan" ? (focusRef.current ?? items[0]?.id ?? null) : null);
                      setTurned(false);
                      setView(v as "fan" | "grid");
                    }}
                    options={[
                      { value: "fan", label: phone ? "Cards" : "Fan" },
                      { value: "grid", label: "Grid" },
                    ]}
                  />
                  <button type="button" className="uc-btn" data-size="icon" aria-label="Close" onClick={closeCurrent}>
                    <ChromeIcon name="x" />
                  </button>
                </span>
              </motion.div>
              {stripLaid ? (
                <>
                  <motion.div
                    ref={stripRef}
                    className="uc-strip"
                    style={{ "--uc-strip-max": `${flip ? FLIP_W : STRIP_W}px` } as CSSProperties}
                    // Rises and fades in as one compositor move, and out again (DECISIONS 83); under reduced motion it neither
                    // rises nor slides between cards.
                    initial={{ opacity: 0, transform: poseTransform(0, reduce ? 0 : 24, 0) }}
                    animate={{ opacity: centred ? 1 : 0, transform: poseTransform(0, centred || reduce ? 0 : 24, 0) }}
                    transition={fade}
                    onAnimationComplete={onAnchorSettled}
                    // A finger or a wheel on the strip takes over from an arrow's slide.
                    onPointerDown={() => (heading.current = null)}
                    onWheel={() => (heading.current = null)}
                    // Beside the cards (above or below the one in place) is blank space, which closes, as the fan's does.
                    onClick={(e) => e.target === e.currentTarget && close()}
                  >
                    {items.map((it, i) => {
                      const inHand = focus === it.id;
                      return (
                        <div
                          key={it.id}
                          className="uc-rcard"
                          role="group"
                          // A card that only shows takes the keyboard itself, named by its words and its place; a
                          // flashcard's open control takes it.
                          tabIndex={flip ? undefined : inHand ? 0 : -1}
                          aria-label={flip || !titles[it.id] ? place(it, i) : `${titles[it.id]}, ${place(it, i)}`}
                          aria-hidden={inHand ? undefined : "true"}
                          data-turn={flip ? (inHand && turned ? "back" : "front") : undefined}
                          data-open={flip ? undefined : ""}
                          data-flip={flip ? "" : undefined}
                          ref={(el) => {
                            cardRefs.current[it.id] = el;
                          }}
                          style={{ borderRadius: 20, boxShadow: shadowLift }}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (closing.current) return;
                            // A peeking card comes into place; the card in place turns over, or is the card's own press.
                            if (!inHand) goTo(it.id);
                            else if (flip) void turnCard();
                          }}
                        >
                          {flip ? opener(it, inHand && turned, inHand ? 0 : -1) : null}
                          {/* What a card holds is out of reach until it is in place; the card itself still takes a tap and a swipe. */}
                          <div className="uc-strip-body" {...(inHand ? {} : { inert: "" })}>
                            {flip ? turnFace(it, inHand) : face(it, true)}
                          </div>
                        </div>
                      );
                    })}
                  </motion.div>
                  {n > 1 ? (
                    <motion.div className="uc-strip-nav" initial={{ opacity: 0 }} animate={{ opacity: centred ? 1 : 0 }} transition={{ duration: reduce ? 0 : 0.18 }}>
                      {(() => {
                        const at = items.findIndex((it) => it.id === focus);
                        return (
                          <>
                            <button type="button" className="uc-btn" data-size="icon" aria-label="Previous card" aria-disabled={at <= 0 ? "true" : undefined} onClick={() => step(at - 1)}>
                              <ChromeIcon name="chevron-left" />
                            </button>
                            <button type="button" className="uc-btn" data-size="icon" aria-label="Next card" aria-disabled={at >= n - 1 ? "true" : undefined} onClick={() => step(at + 1)}>
                              <ChromeIcon name="chevron-right" />
                            </button>
                          </>
                        );
                      })()}
                    </motion.div>
                  ) : null}
                </>
              ) : view === "fan" ? (
                <div ref={stage} className="uc-fan-stage" onClick={() => (focus && !closing.current ? setFocus(null) : close())}>
                  <motion.div
                    className="uc-fan-anchor"
                    onClick={(e) => e.stopPropagation()}
                    initial={false}
                    animate={{ transform: centred ? poseTransform(centre.x, centre.y, 0) : poseTransform(deckRect?.left ?? 0, deckRect?.top ?? 0, 0) }}
                    // Travels to the centre and back; anything else is a jump to where the deck is now, measured at the
                    // click (a deck that moved while it was pressed, under a streaming reply, is not slid to).
                    transition={centred || closing.current ? t : { duration: 0 }}
                    onAnimationComplete={onAnchorSettled}
                  >
                    {ord.map((it, i) => {
                      const at = fanOrd.findIndex((laid) => laid.id === it.id);
                      const p = at < 0 ? fanPos(i, ord) : fanPos(at, fanOrd);
                      const s = stackPose(n - 1 - i);
                      const focused = focus === it.id;
                      // Under the opened card: hidden at every width, so none shows beneath or beside it on a phone.
                      const covered = focus !== null && !focused;
                      return (
                        <motion.div
                          key={it.id}
                          className="uc-rcard uc-fan-card"
                          role="group"
                          aria-label={place(it)}
                          data-open={!flip && focused ? "" : undefined}
                          data-turn={flip && focused ? (turned ? "back" : "front") : undefined}
                          aria-hidden={covered ? "true" : undefined}
                          data-flip={flip ? "" : undefined}
                          data-behind={flip && covered ? "" : undefined}
                          {...(covered ? { inert: "" } : {})}
                          ref={(el) => {
                            cardRefs.current[it.id] = el;
                          }}
                          style={{
                            position: "absolute",
                            borderRadius: 20,
                            zIndex: centred ? p.zIndex : i,
                            boxShadow: focused ? shadowLift : shadow,
                            width: focused ? faceW : undefined,
                            pointerEvents: covered ? "none" : undefined,
                          }}
                          // Mounted where the deck draws it: a fan card with no initial pose was read from the page and
                          // moved from the deck's top card to its own place first, so a deck of many turned cards
                          // snapped into one straight card before it fanned (DECISIONS 83).
                          initial={false}
                          animate={{ transform: centred ? poseTransform(p.x, p.y, p.rotate) : poseTransform(s.x, s.y, s.r), opacity: centred && covered ? 0 : 1 }}
                          transition={fade}
                          onClick={pressCard(it.id)}
                        >
                          {opener(it, flip ? focused && turned : focused, covered ? -1 : 0)}
                          {face(it, focused)}
                        </motion.div>
                      );
                    })}
                  </motion.div>
                </div>
              ) : (
                <div className="uc-fan-grid" onClick={closeNow}>
                  {items.map((it, i) => {
                    const focused = focus === it.id;
                    return (
                      <div
                        key={it.id}
                        className="uc-rcard"
                        role="group"
                        aria-label={place(it, i)}
                        data-open={!flip && focused ? "" : undefined}
                        data-turn={flip && focused ? (turned ? "back" : "front") : undefined}
                        data-flip={flip ? "" : undefined}
                        ref={(el) => {
                          cardRefs.current[it.id] = el;
                        }}
                        style={{ borderRadius: 20, boxShadow: focused ? shadowLift : shadow }}
                        onClick={pressCard(it.id)}
                      >
                        {opener(it, flip ? focused && turned : focused, 0)}
                        {face(it, focused)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

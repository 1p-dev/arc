/**
 * The deck on a phone (DECISIONS 95, lane cards-phone-deck): the live check found a fan of five or more cards running
 * past a 390 px screen (twelve: eight cards outside, by up to 155 px), and a fan of twelve fitted in would be a pile.
 * So under the phone breakpoint an opened deck is a strip: its cards in their own order, one card wide with the next
 * peeking, swiped by touch or stepped by the arrows and the keys, snapping to each card, the place in the bar. The
 * desktop fan is unchanged (its own tests, CardStack.test.tsx and CardStack.motion.test.tsx). Flashcards keep their
 * one-card flow in the strip, and the back's two marks are a tick and a cross (DECISIONS 96).
 *
 * jsdom lays nothing out and scrolls nothing, so the browser's part is stood in for: the strip's boxes (each card the
 * screen less 64 px, 12 px apart, the first 32 px in), `scrollTo`, and the `IntersectionObserver` that tells the strip
 * which card a swipe has brought into place. Every look at layout is counted, so a swipe can be held to reading none.
 * The stylesheet's rules are put in a jsdom sheet and read as the values that reach each part. Chrome's own reading
 * (every card inside the screen at 320 to 430, the snap, a touch swipe, the presses) is in
 * ui/dev-cards/gallery-phone-deck.shoot.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import CardStack from "./CardStack";
import { host } from "./test-host-b";

/** The top-level rules of a card stylesheet, comments stripped, at-rule blocks kept apart (`media`). */
function rules(file: string): { top: string[]; media: Array<{ query: string; body: string }> } {
  const text = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const top: string[] = [];
  const media: Array<{ query: string; body: string }> = [];
  let index = 0;
  for (;;) {
    const open = text.indexOf("{", index);
    if (open < 0) return { top, media };
    let depth = 1;
    let cursor = open + 1;
    for (; depth > 0; cursor += 1) {
      if (text[cursor] === "{") depth += 1;
      if (text[cursor] === "}") depth -= 1;
    }
    const head = text.slice(index, open).trim();
    if (head.startsWith("@media")) media.push({ query: head, body: text.slice(open + 1, cursor - 1) });
    else if (!head.startsWith("@")) top.push(text.slice(index, cursor).trim());
    index = cursor;
  }
}
const CSS = rules(path.resolve(__dirname, "../styles/components.css"));
/** The declarations of the rule whose selector list is exactly `selector`. */
const rule = (selector: string) => CSS.top.find((r) => r.slice(0, r.indexOf("{")).trim() === selector)?.slice(selector.length) ?? "";

let sheet: HTMLStyleElement;
beforeAll(() => {
  sheet = document.createElement("style");
  document.head.appendChild(sheet);
  for (const r of CSS.top) {
    try {
      (sheet.sheet as CSSStyleSheet).insertRule(r, (sheet.sheet as CSSStyleSheet).cssRules.length);
    } catch {
      // A selector jsdom cannot parse (`:has()` and the like) reaches nothing here.
    }
  }
});
afterAll(() => sheet.remove());

// ── The browser's part ─────────────────────────────────────────────────────────────────────────────────────────────

const screenW = { value: 390 };
const GAP = 12;
const cardW = () => screenW.value - 64;
let layoutReads = 0;
const inStrip = (el: Element) => el.parentElement?.classList.contains("uc-strip") === true;
const scrolls: Array<{ left: number; behavior: ScrollBehavior | undefined }> = [];

class FakeObserver {
  static live: FakeObserver[] = [];
  readonly targets: Element[] = [];
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit = {},
  ) {
    FakeObserver.live.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve(target: Element) {
    this.targets.splice(this.targets.indexOf(target), 1);
  }
  disconnect() {
    this.targets.length = 0;
    FakeObserver.live = FakeObserver.live.filter((o) => o !== this);
  }
  takeRecords() {
    return [];
  }
}

const saved: Array<[object, string, PropertyDescriptor | undefined]> = [];
function stand(target: object, key: string, descriptor: PropertyDescriptor) {
  saved.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
}

beforeEach(() => {
  screenW.value = 390;
  layoutReads = 0;
  scrolls.length = 0;
  FakeObserver.live = [];
  Object.assign(window, { innerWidth: 390, innerHeight: 844 });
  stand(window, "IntersectionObserver", { writable: true, value: FakeObserver });
  stand(HTMLElement.prototype, "offsetLeft", {
    get(this: HTMLElement) {
      layoutReads += 1;
      return inStrip(this) ? 32 + [...(this.parentElement as HTMLElement).children].indexOf(this) * (cardW() + GAP) : 0;
    },
  });
  stand(HTMLElement.prototype, "offsetWidth", {
    get(this: HTMLElement) {
      layoutReads += 1;
      return inStrip(this) ? cardW() : 0;
    },
  });
  stand(Element.prototype, "clientWidth", {
    get(this: Element) {
      layoutReads += 1;
      return this.classList.contains("uc-strip") ? screenW.value : 0;
    },
  });
  const rect = Element.prototype.getBoundingClientRect;
  stand(Element.prototype, "getBoundingClientRect", {
    writable: true,
    value(this: Element) {
      layoutReads += 1;
      return rect.call(this);
    },
  });
  stand(Element.prototype, "scrollTo", {
    writable: true,
    value(this: Element, options: ScrollToOptions) {
      scrolls.push({ left: options.left ?? 0, behavior: options.behavior });
    },
  });
});
afterEach(() => {
  for (const [target, key, descriptor] of saved.reverse()) {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else delete (target as Record<string, unknown>)[key];
  }
  saved.length = 0;
  Object.assign(window, { innerWidth: 1024, innerHeight: 768 });
});

/** Where the strip scrolls to put card `i` (from 0) in place: its left edge less the room either side of it. */
const placeOf = (i: number) => 32 + i * (cardW() + GAP) - (screenW.value - cardW()) / 2;

/** A swipe as the browser reports it: how much of each card (by place, from 0) shows in the strip. */
function see(ratios: Record<number, number>) {
  const strip = document.querySelector(".uc-strip") as HTMLElement;
  const observer = FakeObserver.live.find((o) => o.options.root === strip);
  if (!observer) throw new Error("nothing watches the strip");
  const cards = [...strip.children];
  const entries = Object.entries(ratios).map(([i, ratio]) => ({ target: cards[Number(i)], intersectionRatio: ratio, isIntersecting: ratio > 0 }) as unknown as IntersectionObserverEntry);
  act(() => observer.callback(entries, observer as unknown as IntersectionObserver));
}

// ── The decks ──────────────────────────────────────────────────────────────────────────────────────────────────────

const wrapper = ({ children }: { children: ReactNode }) => <div className="ui-card">{children}</div>;
const sites = (n: number) =>
  Array.from({ length: n }, (_, i) => (
    <div key={`s${i + 1}`} id={`s${i + 1}`} className="uc-column">
      <p className="uc-text">Site {i + 1}</p>
      <a className="uc-link" href={`https://example.com/${i + 1}`}>
        Open
      </a>
    </div>
  ));
const IDS = ["a", "b", "c"];
const FRONTS = IDS.map((id) => (
  <div key={id} id={id} className="uc-column">
    <p className="uc-text" data-variant="h2">
      Question {id.toUpperCase()}
    </p>
  </div>
));
const BACKS = IDS.map((id) => (
  <div key={`${id}-back`} id={`${id}-back`} className="uc-column">
    <p className="uc-text" data-variant="h3">
      Answer {id.toUpperCase()}
    </p>
  </div>
));

async function openSites(n = 12, props: Record<string, unknown> = {}) {
  const h = host("deck");
  const view = render(
    <CardStack {...h} label={`${n} sites`} {...props}>
      {sites(n)}
    </CardStack>,
    { wrapper },
  );
  fireEvent.click(screen.getByRole("button", { name: `Open ${n} sites, ${n} card${n === 1 ? "" : "s"}` }));
  const dialog = await screen.findByRole("dialog", { name: `${n} sites` });
  return { ...view, h, dialog };
}
const strip = (dialog: HTMLElement) => dialog.querySelector(".uc-strip") as HTMLElement | null;
const stripCards = (dialog: HTMLElement) => [...(strip(dialog)?.children ?? [])] as HTMLElement[];
const place = (dialog: HTMLElement) => dialog.querySelector(".uc-overlay-count")?.textContent ?? null;
/** The card in place: the one a screen reader is given, and the keyboard reaches. */
const inPlace = (dialog: HTMLElement) => stripCards(dialog).filter((card) => card.getAttribute("aria-hidden") !== "true");
/** A flashcard's open control, which turns it and takes the keyboard: the card is a group named by its place (lane cards-a11y). */
const openOf = (card: Element | undefined) => card?.querySelector(":scope > .uc-rcard-open") as HTMLElement;

describe("under the phone breakpoint an opened deck is a strip (DECISIONS 95)", () => {
  it("lays its cards out one after another in their own order, with no fan, from 320 to 699 px; the fan from 700", { timeout: 30000 }, async () => {
    for (const width of [320, 390, 430, 699, 700, 1280]) {
      screenW.value = width;
      Object.assign(window, { innerWidth: width });
      const { dialog, unmount } = await openSites(12);
      if (width < 700) {
        expect(strip(dialog), `${width}`).not.toBeNull();
        expect(dialog.querySelector(".uc-fan-anchor"), `${width}`).toBeNull();
        const cards = stripCards(dialog);
        expect(cards.map((card) => card.textContent?.replace("Open", "").trim())).toEqual(Array.from({ length: 12 }, (_, i) => `Site ${i + 1}`));
        // Laid out by the strip, never posed by the fan: no card carries a transform of its own.
        for (const card of cards) expect(card.style.transform, `${width}`).toBe("");
        expect(dialog).toHaveAttribute("data-layout", "strip");
      } else {
        expect(strip(dialog), `${width}`).toBeNull();
        expect(dialog.querySelector(".uc-fan-anchor"), `${width}`).not.toBeNull();
        expect(dialog).not.toHaveAttribute("data-layout");
      }
      unmount();
    }
  });

  it("is a sideways scroller that snaps to each card, keeps every card inside the screen, and never pulls the page back", () => {
    const box = rule(".ui-card .uc-strip");
    expect(box).toMatch(/overflow-x:\s*auto/);
    expect(box).toMatch(/overflow-y:\s*hidden/);
    expect(box).toMatch(/scroll-snap-type:\s*x mandatory/);
    // A swipe past the first or last card goes on to the page's root, whose overscroll-behavior keeps the browser from
    // going back or forward a page (the describe block "a swipe past either end stays in the chat" below).
    expect(box).toMatch(/overscroll-behavior-x:\s*auto/);
    // The screen less 64 px a card, the first and last centred: 20 px of the next card peeks past 12 px of gap.
    expect(box).toMatch(/padding-inline:\s*max\(32px, calc\(\(100% - var\(--uc-strip-max\)\) \/ 2\)\)/);
    const card = rule(".ui-card .uc-strip > .uc-rcard");
    expect(card).toMatch(/flex:\s*none/);
    expect(card).toMatch(/width:\s*min\(100%, var\(--uc-strip-max\)\)/);
    expect(card).toMatch(/max-height:\s*100%/);
    expect(card).toMatch(/scroll-snap-align:\s*center/);
    // One card a swipe, however hard the fling.
    expect(card).toMatch(/scroll-snap-stop:\s*always/);
  });

  it("opens on the first card, its place in the bar, the others out of the keyboard's and a screen reader's way", async () => {
    const { dialog } = await openSites(12);
    expect(place(dialog)).toBe("1 / 12");
    expect(inPlace(dialog)).toHaveLength(1);
    // A card that only shows is named by its words and its place (lane cards-a11y).
    expect(inPlace(dialog)[0]).toHaveAttribute("aria-label", "Site 1, Card 1 of 12");
    expect(inPlace(dialog)[0]).toHaveAttribute("tabindex", "0");
    for (const card of stripCards(dialog).slice(1)) {
      expect(card).toHaveAttribute("aria-hidden", "true");
      expect(card).toHaveAttribute("tabindex", "-1");
      // What it holds (its links) cannot be reached, but the card itself still takes a tap and a swipe.
      expect(card.querySelector("[inert]")).not.toBeNull();
      expect(card).not.toHaveAttribute("inert");
    }
    // Put in place at once, before the strip is drawn: no slide from the first card.
    expect(strip(dialog)?.scrollLeft).toBe(placeOf(0));
  });

  it("opens on the chosen card when there is one", async () => {
    const { dialog } = await openSites(12, { choose: true, value: "s7", action: { event: { name: "choose" } } });
    expect(place(dialog)).toBe("7 / 12");
    expect(strip(dialog)?.scrollLeft).toBe(placeOf(6));
  });

  it("steps one card with the arrows, smoothly, to the card's own snap place, and the place follows at once", async () => {
    const { dialog } = await openSites(12);
    const next = within(dialog).getByRole("button", { name: "Next card" });
    const previous = within(dialog).getByRole("button", { name: "Previous card" });
    expect(previous).toHaveAttribute("aria-disabled", "true");
    next.focus();
    fireEvent.click(next);
    expect(scrolls.at(-1)).toEqual({ left: placeOf(1), behavior: "smooth" });
    expect(place(dialog)).toBe("2 / 12");
    // A card that only shows is named by its words and its place (lane cards-a11y).
    expect(inPlace(dialog)[0]).toHaveAttribute("aria-label", "Site 2, Card 2 of 12");
    // The press keeps its focus (it is pressed again for the next card).
    expect(document.activeElement).toBe(next);
    fireEvent.click(previous);
    expect(scrolls.at(-1)).toEqual({ left: placeOf(0), behavior: "smooth" });
    expect(place(dialog)).toBe("1 / 12");
    // At an end the arrow does nothing, and stays where focus can rest on it.
    fireEvent.click(previous);
    expect(scrolls).toHaveLength(2);
    expect(previous).not.toBeDisabled();
  });

  it("steps with the keys, the arrows one card and Home and End to the ends, focus going with the card", async () => {
    const { dialog } = await openSites(12);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(place(dialog)).toBe("2 / 12");
    expect(document.activeElement).toBe(inPlace(dialog)[0]);
    fireEvent.keyDown(window, { key: "End" });
    expect(place(dialog)).toBe("12 / 12");
    expect(scrolls.at(-1)).toEqual({ left: placeOf(11), behavior: "smooth" });
    expect(within(dialog).getByRole("button", { name: "Next card" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(place(dialog)).toBe("11 / 12");
    fireEvent.keyDown(window, { key: "Home" });
    expect(place(dialog)).toBe("1 / 12");
    expect(document.activeElement).toBe(inPlace(dialog)[0]);
  });

  it("follows a swipe: the card that shows most once past half is the card in place, read with no look at layout", async () => {
    const { dialog } = await openSites(12);
    const observer = FakeObserver.live.find((o) => o.options.root === strip(dialog));
    expect(observer?.targets).toHaveLength(12);
    layoutReads = 0;
    see({ 0: 0.6, 1: 0.4 });
    expect(place(dialog)).toBe("1 / 12");
    see({ 0: 0.45, 1: 0.55 });
    expect(place(dialog)).toBe("2 / 12");
    see({ 1: 1, 0: 0.07, 2: 0.07 });
    expect(place(dialog)).toBe("2 / 12");
    see({ 1: 0.3, 2: 0.7 });
    expect(place(dialog)).toBe("3 / 12");
    // A card that only shows is named by its words and its place (lane cards-a11y).
    expect(inPlace(dialog)[0]).toHaveAttribute("aria-label", "Site 3, Card 3 of 12");
    // Nothing of the strip's layout was read while it moved: the observer reports, the strip reads nothing.
    expect(layoutReads).toBe(0);
    expect(scrolls).toHaveLength(0);
  });

  it("keeps the place an arrow gave while the strip slides past the cards between", async () => {
    const { dialog } = await openSites(12);
    fireEvent.keyDown(window, { key: "End" });
    expect(place(dialog)).toBe("12 / 12");
    // Passing the cards between on its way (each reported as it comes and as it goes), the place stays at the card it
    // is going to.
    see({ 0: 0.2, 1: 1, 2: 0.2 });
    see({ 0: 0, 1: 0, 2: 0, 5: 1 });
    expect(place(dialog)).toBe("12 / 12");
    see({ 5: 0, 10: 0.07, 11: 1 });
    expect(place(dialog)).toBe("12 / 12");
    // Once it has arrived a swipe moves the place again.
    see({ 11: 0.4, 10: 0.6 });
    expect(place(dialog)).toBe("11 / 12");
  });

  it("leaves the arrows, Home and End to a control in the card in place that answers them itself; a link or the card steps", async () => {
    const own = (
      <div key="k1" id="k1" className="uc-column">
        <input type="range" aria-label="Seek" defaultValue={50} />
        <input type="text" aria-label="Note" defaultValue="hello" />
        <span role="radio" aria-checked="true" tabIndex={0}>
          One
        </span>
        {/* A group stepped by its own arrows (roving.ts) takes the key with preventDefault, whatever its role. */}
        <div role="group" aria-label="Own" tabIndex={0} onKeyDown={(e) => e.preventDefault()}>
          Own
        </div>
        <a className="uc-link" href="https://example.com/k1">
          Open
        </a>
      </div>
    );
    render(
      <CardStack {...host("deck")} label="5 cards">
        {[own, ...sites(4)]}
      </CardStack>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 5 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "5 cards" });
    const card = inPlace(dialog)[0];
    const controls: Array<[HTMLElement, boolean]> = [
      // The browser's own step and caret: the key reaches them uncancelled.
      [within(card).getByRole("slider", { name: "Seek" }), true],
      [within(card).getByRole("textbox", { name: "Note" }), true],
      [within(card).getByRole("radio", { name: "One" }), true],
      [within(card).getByRole("group", { name: "Own" }), false],
    ];
    for (const [control, browsers] of controls) {
      control.focus();
      for (const key of ["ArrowRight", "ArrowLeft", "Home", "End"]) {
        // fireEvent says whether the default ran: the deck must not cancel the slider's step or the caret's move.
        expect(fireEvent.keyDown(control, { key }), `${control.getAttribute("aria-label") ?? control.textContent} ${key}`).toBe(browsers);
        expect(place(dialog)).toBe("1 / 5");
        expect(document.activeElement).toBe(control);
      }
    }
    expect(scrolls).toHaveLength(0);
    // A link holds no such key: the strip steps from it, focus going with the card.
    const link = within(card).getByRole("link", { name: "Open" });
    link.focus();
    expect(fireEvent.keyDown(link, { key: "ArrowRight" })).toBe(false);
    expect(place(dialog)).toBe("2 / 5");
    expect(document.activeElement).toBe(inPlace(dialog)[0]);
    fireEvent.keyDown(inPlace(dialog)[0], { key: "Home" });
    expect(place(dialog)).toBe("1 / 5");
    // Many steps over a fresh deck: past vitest's 5 s default on a loaded machine, though it takes about 1 s alone.
  }, 20_000);

  it("brings a peeking card into place with a tap on it, and closes on a tap beside the cards", async () => {
    const { dialog } = await openSites(12);
    fireEvent.click(stripCards(dialog)[1]);
    expect(scrolls.at(-1)).toEqual({ left: placeOf(1), behavior: "smooth" });
    expect(place(dialog)).toBe("2 / 12");
    // A tap on the card in place is the card's own (its links), not a step.
    fireEvent.click(stripCards(dialog)[1]);
    expect(scrolls).toHaveLength(1);
    fireEvent.click(strip(dialog) as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });

  it("closes with Esc, focus back on the deck", async () => {
    const { dialog } = await openSites(5);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open 5 sites, 5 cards" }));
    expect(dialog.isConnected).toBe(false);
  });

  it("offers Choose on each card, and Choose answers with the card in place", { timeout: 15000 }, async () => {
    const action = { event: { name: "choose" } };
    const { dialog, h } = await openSites(5, { choose: true, action });
    expect(within(dialog).getAllByRole("button", { name: "Choose", hidden: true })).toHaveLength(5);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.click(within(inPlace(dialog)[0]).getByRole("button", { name: "Choose" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "choose", context: { value: "s2" } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });

  it("has no arrows for a deck of one, and the strip stays the screen's width less its gutters", async () => {
    const { dialog } = await openSites(1);
    expect(within(dialog).queryByRole("button", { name: "Next card" })).toBeNull();
    expect(place(dialog)).toBe("1 / 1");
  });

  it("gives the arrows a 44 px press, drawn that size, in the scrim's colours", () => {
    const nav = rule(".ui-card .uc-strip-nav .uc-btn");
    expect(nav).toMatch(/width:\s*44px/);
    expect(nav).toMatch(/height:\s*44px/);
    expect(CSS.top.some((r) => /\.uc-strip-nav \.uc-btn/.test(r.slice(0, r.indexOf("{"))) && /background:\s*var\(--uc-scrim-fill\)/.test(r))).toBe(true);
  });
});

// ── The browser's back and forward swipe (live phone recheck D2-obs, lane strip-overscroll) ─────────────────────────

/** Every rule of the card stylesheets, in the order styles/index.ts imports them, inside at-rule blocks too (a rule
 *  under a media query counts as if it held: stricter, never looser), comments stripped. */
function allRules(): Array<{ selectors: string[]; body: string; order: number }> {
  const out: Array<{ selectors: string[]; body: string; order: number }> = [];
  const walk = (text: string) => {
    let index = 0;
    for (;;) {
      const open = text.indexOf("{", index);
      if (open < 0) return;
      let depth = 1;
      let cursor = open + 1;
      for (; depth > 0; cursor += 1) {
        if (text[cursor] === "{") depth += 1;
        if (text[cursor] === "}") depth -= 1;
      }
      const head = text.slice(index, open).trim();
      const body = text.slice(open + 1, cursor - 1);
      if (head.startsWith("@")) {
        if (!/^@(-webkit-)?keyframes/.test(head)) walk(body);
      } else out.push({ selectors: splitList(head), body, order: out.length });
      index = cursor;
    }
  };
  for (const file of ["tokens", "surfaces", "chat", "components", "motion"]) {
    walk(fs.readFileSync(path.resolve(__dirname, `../styles/${file}.css`), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""));
  }
  return out;
}
/** A selector list split at its top-level commas. */
function splitList(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === "(" || list[i] === "[") depth += 1;
    if (list[i] === ")" || list[i] === "]") depth -= 1;
    if (list[i] === "," && depth === 0) {
      parts.push(list.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(list.slice(start).trim());
  return parts.filter(Boolean);
}
type Specificity = [number, number, number];
const later = (a: Specificity, b: Specificity) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
/** A selector's specificity: ids, then classes, attributes and pseudo-classes, then types and pseudo-elements; `:is`,
 *  `:not` and `:has` count as their most specific argument, `:where` as nothing. */
function specificity(selector: string): Specificity {
  const total: Specificity = [0, 0, 0];
  let rest = selector;
  const fn = /:(is|not|has|where)\(([^()]*)\)/;
  for (let m = fn.exec(rest); m; m = fn.exec(rest)) {
    if (m[1] !== "where") {
      const best = splitList(m[2]).map(specificity).sort(later).at(-1) ?? [0, 0, 0];
      best.forEach((n, i) => (total[i] += n));
    }
    rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
  }
  const count = (pattern: RegExp, slot: 0 | 1 | 2) => {
    rest = rest.replace(pattern, () => ((total[slot] += 1), " "));
  };
  count(/\[[^\]]*\]/g, 1);
  count(/::[\w-]+(\([^)]*\))?/g, 2);
  count(/:[\w-]+(\([^)]*\))?/g, 1);
  count(/#[\w-]+/g, 0);
  count(/\.[\w-]+/g, 1);
  count(/(?<![\w-])[a-zA-Z][\w-]*/g, 2);
  return total;
}
/** The overscroll-behavior that reaches an element from the card stylesheets, per axis, and the rule it came from: the
 *  cascade by specificity, then order, over every rule that sets the shorthand or a longhand. jsdom computes none. */
function overscroll(el: Element, rules = allRules()) {
  const axis = { x: { value: "auto", from: "", spec: [-1, 0, 0] as Specificity, order: -1 }, y: { value: "auto", from: "", spec: [-1, 0, 0] as Specificity, order: -1 } };
  for (const r of rules) {
    const declared: { x?: string; y?: string } = {};
    for (const m of r.body.matchAll(/overscroll-behavior(-x|-y)?\s*:\s*([^;]+)/g)) {
      const values = m[2].trim().split(/\s+/);
      if (m[1] === "-x") declared.x = values[0];
      else if (m[1] === "-y") declared.y = values[0];
      else [declared.x, declared.y] = [values[0], values[1] ?? values[0]];
    }
    if (!declared.x && !declared.y) continue;
    for (const selector of r.selectors) {
      // A selector jsdom cannot read fails the test rather than going unseen.
      if (!el.matches(selector)) continue;
      const spec = specificity(selector);
      for (const key of ["x", "y"] as const) {
        const value = declared[key];
        const now = axis[key];
        if (value && (later(spec, now.spec) > 0 || (later(spec, now.spec) === 0 && r.order >= now.order))) axis[key] = { value, from: selector, spec, order: r.order };
      }
    }
  }
  return { x: axis.x.value, y: axis.y.value, from: { x: axis.x.from, y: axis.y.from } };
}

describe("a swipe past either end stays in the chat (live phone recheck D2-obs)", () => {
  // In Chrome a sideways touch swipe that scrolls nothing is the browser's back or forward swipe unless the page says
  // no, and the page says so only when the swipe reaches its root: html's `overscroll-behavior: none` (index.css). A
  // scroller on the way with `overscroll-behavior-x: contain` or `none` stops the swipe short of the root, the page then
  // reports nothing, and the browser decides on whatever it was last told, or on nothing: on the strip's first card a
  // swipe to the right went back a page, on its last a swipe to the left forward (headless Chrome 153, touch emulated,
  // 320, 390 and 430), and on the fan's opened card either way (768 and 1280 with touch;
  // .local/cards-shots/strip-overscroll/tools/backswipe.mjs). So nothing in the strip or the fan may stop a sideways
  // swipe: the strip's own overscroll is auto across, and an opened card's is contained up and down only.

  it("leaves the browser's swipe to the page's root, which refuses it: html at overscroll-behavior none", () => {
    // html's none is the one that counts; the cards' overlay is fixed, so a swipe on it reaches html without passing body.
    const root = fs.readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(root).toMatch(/(^|\n)\s*html(,\s*body)?\s*\{[^}]*overscroll-behavior:\s*none;/);
  });

  it("stops no sideways swipe anywhere in the opened deck: the strip across auto, each card contained up and down only, the bar's switch auto", async () => {
    const { dialog } = await openSites(12);
    const box = strip(dialog) as HTMLElement;
    expect(overscroll(box)).toEqual({ x: "auto", y: "auto", from: { x: ".ui-card .uc-strip", y: "" } });
    for (const card of stripCards(dialog)) expect(overscroll(card)).toEqual({ x: "auto", y: "contain", from: { x: ".ui-card .uc-strip > .uc-rcard", y: ".ui-card .uc-strip > .uc-rcard" } });
    const rules = allRules();
    // Without the strip's card rule a card is the fan's opened card, which is contained up and down only too (below).
    const fanOnly = rules.filter((r) => !r.selectors.includes(".ui-card .uc-strip > .uc-rcard"));
    expect(overscroll(stripCards(dialog)[0], fanOnly)).toMatchObject({ x: "auto", y: "contain" });
    // The whole overlay: the strip, its bar (the view switch's track went back a page too) and the arrows.
    const track = dialog.querySelector(".uc-overlay-bar .uc-track-row") as HTMLElement;
    expect(overscroll(track, rules)).toMatchObject({ x: "auto", from: { x: ".ui-card .uc-track-row" } });
    for (const el of [dialog, ...dialog.querySelectorAll("*")]) expect(overscroll(el, rules).x, el.outerHTML.slice(0, 80)).toBe("auto");
  });

  it("stops none on a flashcard's front or back either", async () => {
    const h = host("deck");
    render(
      <CardStack {...h} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={vi.fn()} value={{}}>
        {FRONTS}
      </CardStack>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Honeybees, 3 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "Honeybees" });
    const card = inPlace(dialog)[0];
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("data-turn", "back"));
    const box = strip(dialog) as HTMLElement;
    const rules = allRules();
    for (const el of [box, ...box.querySelectorAll("*")]) expect(overscroll(el, rules).x, el.outerHTML.slice(0, 80)).toBe("auto");
    expect(overscroll(card, rules)).toMatchObject({ x: "auto", y: "contain" });
  });

  // The fan, at 700 px and over, on a touch screen (a tablet, a touch laptop): a sideways swipe on the opened card went
  // back a page at 768 and 1280 while that card was contained both ways.
  const OPENED = ".ui-card .uc-rcard:is([data-turn], [data-open])";
  for (const width of [768, 1280]) {
    it(`stops none on the fan's opened card at ${width} px: contained up and down only, nothing in the overlay stopping a swipe`, async () => {
      screenW.value = width;
      Object.assign(window, { innerWidth: width });
      const { dialog } = await openSites(12);
      expect(strip(dialog)).toBeNull();
      const card = dialog.querySelectorAll<HTMLElement>(".uc-fan-card")[1];
      fireEvent.click(card);
      expect(card.querySelector(":scope > .uc-rcard-open")).toHaveAttribute("aria-pressed", "true");
      const rules = allRules();
      expect(overscroll(card, rules)).toEqual({ x: "auto", y: "contain", from: { x: OPENED, y: OPENED } });
      // The whole overlay: the fan's stage and its bar, the view switch among them.
      for (const el of [dialog, ...dialog.querySelectorAll("*")]) expect(overscroll(el, rules).x, el.outerHTML.slice(0, 80)).toBe("auto");
    });
  }

  it("stops none on a flashcard opened and turned in the fan", async () => {
    Object.assign(window, { innerWidth: 1280 });
    screenW.value = 1280;
    render(
      <CardStack {...host("deck")} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={vi.fn()} value={{}}>
        {FRONTS}
      </CardStack>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Honeybees, 3 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "Honeybees" });
    const card = dialog.querySelectorAll<HTMLElement>(".uc-fan-card")[0];
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("data-turn", "front"));
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("data-turn", "back"));
    const rules = allRules();
    expect(overscroll(card, rules)).toMatchObject({ x: "auto", y: "contain" });
    for (const el of [dialog, ...dialog.querySelectorAll("*")]) expect(overscroll(el, rules).x, el.outerHTML.slice(0, 80)).toBe("auto");
  });
});

describe("one card a swipe, from any state (live phone check D2)", () => {
  /** The cards (by place, from 0) a swipe's window has taken out of the snap. */
  const far = (dialog: HTMLElement) => stripCards(dialog).flatMap((card, i) => (card.hasAttribute("data-far") ? [i] : []));
  /** Card 6 of 12 in place, as a swipe there and its rest would leave it. */
  async function atSix() {
    const opened = await openSites(12);
    see({ 0: 0, 5: 1 });
    expect(place(opened.dialog)).toBe("6 / 12");
    return opened;
  }

  it("takes a card the window leaves out out of the snap: Chrome passes a snap-stop card a fling sets off just short of", () => {
    expect(rule(".ui-card .uc-strip > .uc-rcard[data-far]")).toMatch(/scroll-snap-align:\s*none/);
    // The cards keep their own snap and its stop otherwise.
    expect(rule(".ui-card .uc-strip > .uc-rcard")).toMatch(/scroll-snap-stop:\s*always/);
  });

  it("from a finger's touch to its fling's rest, snaps only to the card in place and its neighbours, reading no layout", async () => {
    const { dialog } = await atSix();
    const box = strip(dialog) as HTMLElement;
    layoutReads = 0;
    fireEvent.touchStart(box);
    expect(far(dialog)).toEqual([0, 1, 2, 3, 7, 8, 9, 10, 11]);
    // A hard fling passes card 7 and shows most of card 8 on its way (the observer says so): the window stays put.
    see({ 5: 0.4, 6: 0.6 });
    expect(place(dialog)).toBe("7 / 12");
    see({ 6: 0.45, 7: 0.55 });
    fireEvent.touchEnd(box);
    expect(far(dialog)).toEqual([0, 1, 2, 3, 7, 8, 9, 10, 11]);
    // It comes to rest on card 7, the furthest it can: every card a snap point again.
    see({ 7: 0.2, 6: 1 });
    fireEvent(box, new Event("scrollend"));
    expect(far(dialog)).toEqual([]);
    expect(place(dialog)).toBe("7 / 12");
    // Nothing of the layout was read, and nothing but the finger scrolled the strip.
    expect(layoutReads).toBe(0);
    expect(scrolls).toHaveLength(0);
    // The next touch holds the snap round the card now in place.
    fireEvent.touchStart(box);
    expect(far(dialog)).toEqual([0, 1, 2, 3, 4, 8, 9, 10, 11]);
    fireEvent.touchCancel(box);
    fireEvent(box, new Event("scrollend"));
    expect(far(dialog)).toEqual([]);
  });

  it("keeps the window through a scroll that ends under the finger, and lets go at the rest after it", async () => {
    const { dialog } = await atSix();
    const box = strip(dialog) as HTMLElement;
    fireEvent.touchStart(box);
    fireEvent(box, new Event("scrollend"));
    expect(far(dialog)).toHaveLength(9);
    fireEvent.touchEnd(box);
    fireEvent(box, new Event("scrollend"));
    expect(far(dialog)).toEqual([]);
  });

  it("gives every card its snap back before an arrow, a key or a tap on a peeking card scrolls the strip", async () => {
    const { dialog } = await atSix();
    const box = strip(dialog) as HTMLElement;
    // What the strip holds out of the snap at each scroll it is asked for.
    const heldAtScroll: number[] = [];
    stand(Element.prototype, "scrollTo", {
      writable: true,
      value(this: Element, options: ScrollToOptions) {
        heldAtScroll.push(this.querySelectorAll(":scope > [data-far]").length);
        scrolls.push({ left: options.left ?? 0, behavior: options.behavior });
      },
    });
    // A tap: the finger lifts with nothing scrolled, so no rest lets the window go.
    fireEvent.touchStart(box);
    fireEvent.touchEnd(box);
    expect(far(dialog)).toHaveLength(9);
    // End goes to card 12, which the window had left out: it is a snap point again before the strip moves.
    fireEvent.keyDown(window, { key: "End" });
    expect(scrolls.at(-1)).toEqual({ left: placeOf(11), behavior: "smooth" });
    see({ 5: 0, 11: 1 });
    fireEvent.touchStart(box);
    fireEvent.touchEnd(box);
    fireEvent.click(within(dialog).getByRole("button", { name: "Previous card" }));
    fireEvent.touchStart(box);
    fireEvent.touchEnd(box);
    fireEvent.click(stripCards(dialog)[9]);
    expect(heldAtScroll).toEqual([0, 0, 0]);
    expect(far(dialog)).toEqual([]);
  });

  it("listens to the finger without holding up the scroll: the touch listeners are passive", async () => {
    const added: Array<[string, unknown]> = [];
    const add = EventTarget.prototype.addEventListener;
    stand(EventTarget.prototype, "addEventListener", {
      writable: true,
      value(this: EventTarget, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
        if (this instanceof HTMLElement && this.classList.contains("uc-strip")) added.push([type, options]);
        return add.call(this, type, listener, options);
      },
    });
    await openSites(12);
    for (const type of ["touchstart", "touchend", "touchcancel"]) expect(added).toContainEqual([type, { passive: true }]);
  });
});

describe("flashcards in the strip (DECISIONS 93 and 95)", () => {
  async function openFlash(value: Record<string, string> = {}) {
    const h = host("deck");
    const onChange = vi.fn();
    const view = render(
      <CardStack {...h} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={onChange} value={value}>
        {FRONTS}
      </CardStack>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Honeybees, 3 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "Honeybees" });
    return { ...view, h, onChange, dialog };
  }

  it("opens on the first card not marked, front up, every card a flashcard's face", async () => {
    const { dialog } = await openFlash({ a: "knew" });
    expect(place(dialog)).toBe("2 / 3 · Knew 1 · Not yet 0");
    expect(strip(dialog)?.scrollLeft).toBe(placeOf(1));
    for (const card of stripCards(dialog)) expect(card).toHaveAttribute("data-turn", "front");
    expect(inPlace(dialog)[0]).toHaveAttribute("aria-label", "Card 2 of 3");
    expect(openOf(inPlace(dialog)[0])).toHaveAttribute("aria-label", "Question B, press to turn over");
  });

  it("turns the card in place with a tap or Enter, marks it with the tick, and steps to the next card not marked", async () => {
    const { dialog, onChange, rerender, h } = await openFlash();
    const card = inPlace(dialog)[0];
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("data-turn", "back"));
    fireEvent.click(within(card).getByRole("button", { name: "Knew it" }));
    expect(onChange).toHaveBeenLastCalledWith({ a: "knew" });
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={onChange} value={{ a: "knew" }}>
        {FRONTS}
      </CardStack>,
    );
    expect(scrolls.at(-1)).toEqual({ left: placeOf(1), behavior: "smooth" });
    expect(place(dialog)).toBe("2 / 3 · Knew 1 · Not yet 0");
    expect(inPlace(dialog)[0]).toHaveAttribute("data-turn", "front");
    await waitFor(() => expect(document.activeElement).toBe(openOf(inPlace(dialog)[0])));
    // Enter on the open control, a native button, is its click.
    fireEvent.click(openOf(inPlace(dialog)[0]));
    await waitFor(() => expect(inPlace(dialog)[0]).toHaveAttribute("data-turn", "back"));
  });

  it("marks a turned card with the arrow keys rather than stepping, and turns a card back when it leaves its place", async () => {
    const { dialog, onChange } = await openFlash();
    fireEvent.click(inPlace(dialog)[0]);
    await waitFor(() => expect(inPlace(dialog)[0]).toHaveAttribute("data-turn", "back"));
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith({ a: "not-yet" });
    // Front up again, then swiped away while turned: the card it leaves is front up when it comes back.
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    see({ 0: 1, 1: 0.07 });
    fireEvent.click(inPlace(dialog)[0]);
    await waitFor(() => expect(inPlace(dialog)[0]).toHaveAttribute("data-turn", "back"));
    see({ 0: 0.4, 1: 0.6 });
    expect(stripCards(dialog)[0]).toHaveAttribute("data-turn", "front");
  });

  for (const width of [390, 1280]) {
    it(`leaves the arrow keys to a field on a turned card's back, which takes no mark from them, at ${width} px`, { timeout: 15000 }, async () => {
      Object.assign(window, { innerWidth: width });
      screenW.value = width;
      const onChange = vi.fn();
      const backs = IDS.map((id) => (
        <div key={`${id}-back`} id={`${id}-back`} className="uc-column">
          <input type="text" aria-label={`Answer ${id.toUpperCase()}`} defaultValue="nectar" />
        </div>
      ));
      render(
        <CardStack {...host("deck")} label="Honeybees" back={backs} action={{ event: { name: "done" } }} onChange={onChange} value={{}}>
          {FRONTS}
        </CardStack>,
        { wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Honeybees, 3 cards" }));
      const dialog = await screen.findByRole("dialog", { name: "Honeybees" });
      const card = dialog.querySelector<HTMLElement>('.uc-rcard[data-turn]:not([aria-hidden="true"])') as HTMLElement;
      fireEvent.click(card);
      await waitFor(() => expect(card).toHaveAttribute("data-turn", "back"));
      const field = within(card).getByRole("textbox", { name: "Answer A" });
      field.focus();
      for (const key of ["ArrowRight", "ArrowLeft"]) expect(fireEvent.keyDown(field, { key }), key).toBe(true);
      expect(onChange).not.toHaveBeenCalled();
      expect(card).toHaveAttribute("data-turn", "back");
      // From the card's own control the arrows still mark it.
      openOf(card).focus();
      fireEvent.keyDown(openOf(card), { key: "ArrowRight" });
      expect(onChange).toHaveBeenLastCalledWith({ a: "knew" });
    });
  }

  it("closes onto the deck's answer after the last mark, and Start over returns the strip to the first card", async () => {
    const { dialog, onChange, rerender, h } = await openFlash({ a: "knew", b: "not-yet" });
    within(dialog.querySelector(".uc-overlay-bar") as HTMLElement)
      .getByRole("button", { name: "Start over" })
      .click();
    expect(onChange).toHaveBeenLastCalledWith({});
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={onChange} value={{}}>
        {FRONTS}
      </CardStack>,
    );
    expect(scrolls.at(-1)).toEqual({ left: placeOf(0), behavior: "smooth" });
    expect(place(dialog)).toBe("1 / 3 · Knew 0 · Not yet 0");
    rerender(
      <CardStack {...h} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={onChange} value={{ a: "knew", b: "not-yet" }}>
        {FRONTS}
      </CardStack>,
    );
    fireEvent.keyDown(window, { key: "End" });
    fireEvent.click(inPlace(dialog)[0]);
    await waitFor(() => expect(inPlace(dialog)[0]).toHaveAttribute("data-turn", "back"));
    fireEvent.click(within(inPlace(dialog)[0]).getByRole("button", { name: "Knew it" }));
    expect(onChange).toHaveBeenLastCalledWith({ a: "knew", b: "not-yet", c: "knew" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });
});

describe("the tick and the cross on a flashcard's back (DECISIONS 96)", () => {
  async function turned(width: number) {
    Object.assign(window, { innerWidth: width });
    screenW.value = width;
    const view = render(
      <CardStack {...host("deck")} label="Honeybees" back={BACKS} action={{ event: { name: "done" } }} onChange={vi.fn()} value={{}}>
        {FRONTS}
      </CardStack>,
      { wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Honeybees, 3 cards" }));
    const dialog = await screen.findByRole("dialog");
    const card = dialog.querySelector<HTMLElement>('.uc-rcard[data-turn]:not([aria-hidden="true"])') as HTMLElement;
    fireEvent.click(card);
    await waitFor(() => expect(card).toHaveAttribute("data-turn", "back"));
    return { ...view, card };
  }

  for (const width of [390, 1280]) {
    it(`draws a cross (not yet) then a tick (knew it) as icons in the red and green tones, each word under its icon, at ${width} px`, { timeout: 15000 }, async () => {
      const { card } = await turned(width);
      // The card's own open control (lane cards-a11y) is beside the marks, not one of them.
      const marks = within(card).getAllByRole("button").filter((button) => !button.matches(".uc-rcard-open"));
      // Named by the words under them, in the order the arrow keys mark: Not yet on the left, Knew it on the right.
      expect(marks.map((b) => b.textContent)).toEqual(["Not yet", "Knew it"]);
      expect(within(card).getByRole("button", { name: "Not yet" })).toBe(marks[0]);
      expect(within(card).getByRole("button", { name: "Knew it" })).toBe(marks[1]);
      expect(marks.map((b) => b.getAttribute("data-tone"))).toEqual(["danger", "success"]);
      for (const b of marks) {
        expect(b).toHaveClass("uc-mark");
        // The icon in a round tile, the word under it; the icon is not read out.
        const tile = b.querySelector(".uc-mark-icon") as HTMLElement;
        expect(tile).toHaveClass("uc-round");
        expect(tile.querySelector("svg.uc-icon")).toHaveAttribute("aria-hidden", "true");
        expect(b.querySelector(".uc-mark-label")?.textContent).toBe(b.textContent);
      }
      expect(marks[0].querySelector("svg")?.classList.contains("lucide-x")).toBe(true);
      expect(marks[1].querySelector("svg")?.classList.contains("lucide-check")).toBe(true);
    });
  }

  it("draws each icon in a 44 px circle, in its tone on the tone's soft fill, the press the icon and its word together", () => {
    const tile = rule(".ui-card .uc-mark-icon");
    expect(tile).toMatch(/width:\s*44px/);
    expect(tile).toMatch(/height:\s*44px/);
    expect(tile).toMatch(/border-radius:\s*999px/);
    expect(rule('.ui-card .uc-btn.uc-mark[data-tone="success"] .uc-mark-icon')).toMatch(/background:\s*var\(--uc-success-soft\)[\s\S]*color:\s*var\(--uc-success-fg\)/);
    expect(rule('.ui-card .uc-btn.uc-mark[data-tone="danger"] .uc-mark-icon')).toMatch(/background:\s*var\(--uc-danger-soft\)[\s\S]*color:\s*var\(--uc-danger-fg\)/);
    // The button holds the tile and the word: never narrower than 64 px, as tall as both.
    const mark = rule(".ui-card .uc-btn.uc-mark");
    expect(mark).toMatch(/flex-direction:\s*column/);
    expect(mark).toMatch(/min-width:\s*64px/);
    expect(mark).toMatch(/height:\s*auto/);
    // A `.uc-btn` takes the coarse pointer's press layer, which hit-areas.ts fits to its neighbours.
    const coarse = CSS.media.find((m) => m.query.includes("pointer: coarse"))?.body ?? "";
    expect(coarse).toMatch(/\.uc-btn, \.uc-link/);
  });
});

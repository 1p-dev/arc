/**
 * The fan's motion holds its frame rate whatever the count (DECISIONS 83, lane cards-fan-motion): the moving faces
 * carry transform and opacity only, handed to the browser to run on the compositor, every card's move starts in one
 * frame with one timing (no stagger that grows with the count), and nothing reads the deck's layout while the fan is
 * open. jsdom has no Web Animations, so the browser's `Element.animate` is stood in for here: Motion hands it an
 * accelerated value (a transform string, an opacity) and keeps everything else on its own frame loop, so what reaches
 * it is what the compositor would run. Measured in a real Chrome by ui/dev-cards/gallery-fan-motion.measure.mjs.
 *
 * The scrim's backdrop blur is drawn again on every frame anything moves over it (DECISIONS 87, lane cards-scrim), so
 * it is on only while the fan stands still: `Element.getAnimations` is stood in for as well, answering with the moves
 * handed to the browser and, on the scrim, with a CSS transition a test arms (the blur leaving).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

type Started = { element: Element; properties: string[]; from: unknown; delay: number; duration: number; easing: string; animation: FakeAnimation; blurred: boolean };

/**
 * Moves held in flight while a test acts on them, or null when every move lands by itself. A move lands 15 ms after it
 * starts, which can be before a `waitFor` looks again: a test that presses something while a card is still opening
 * holds the moves, so the card is still opening when it looks (`holdMoves`, `releaseMoves`).
 */
let held: FakeAnimation[] | null = null;
function holdMoves() {
  held = [];
}
/** Lets every held move land, as it would have by itself, and stops holding new ones. */
function releaseMoves() {
  const moves = held ?? [];
  held = null;
  for (const move of moves) move.land();
}

/** A Web Animation as far as Motion uses one: it reports its timing, finishes on its own, and can be stopped. */
class FakeAnimation {
  currentTime: number | null = 0;
  startTime: number | null = null;
  playbackRate = 1;
  playState: "running" | "paused" | "finished" | "idle" = "running";
  onfinish: (() => void) | null = null;
  finished: Promise<void>;
  effect: { getComputedTiming: () => { duration: number }; updateTiming: () => void };
  private done!: () => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(duration: number) {
    this.finished = new Promise((resolve) => (this.done = resolve));
    this.effect = { getComputedTiming: () => ({ duration }), updateTiming: () => undefined };
    if (held) held.push(this);
    else this.land();
  }
  /** A move lands in a few milliseconds here; what is checked is what was handed over, not how long it ran. */
  land() {
    this.timer = setTimeout(() => this.finish(), 15);
  }
  finish() {
    if (this.playState === "finished" || this.playState === "idle") return;
    this.playState = "finished";
    this.onfinish?.();
    this.done();
  }
  cancel() {
    clearTimeout(this.timer);
    this.playState = "idle";
  }
  pause() {
    this.playState = "paused";
  }
  play() {
    this.playState = "running";
  }
  commitStyles() {}
}

const started: Started[] = [];
const hadAnimate = Object.hasOwn(Element.prototype, "animate");
const hadGetAnimations = Object.hasOwn(Element.prototype, "getAnimations");

/** A CSS transition as far as the scrim's close reads one: its property, and a finish the test decides. */
type FakeTransition = { transitionProperty: string; playState: string; finished: Promise<void>; end: () => void };
const transitions = new Map<Element, FakeTransition>();
function armTransition(element: Element): FakeTransition {
  let end!: () => void;
  const finished = new Promise<void>((resolve) => (end = resolve));
  const transition: FakeTransition = { transitionProperty: "backdrop-filter", playState: "running", finished, end: () => undefined };
  transition.end = () => {
    transition.playState = "finished";
    transitions.delete(element);
    end();
  };
  transitions.set(element, transition);
  return transition;
}
const scrimBlurred = () => document.querySelector(".uc-overlay-scrim")?.hasAttribute("data-blur") ?? false;

beforeAll(() => {
  // Installed before anything in this file animates: Motion decides once whether the browser can run its moves.
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value(this: Element, keyframes: Record<string, unknown>, options: { delay?: number; duration?: number; easing?: string } = {}) {
      const animation = new FakeAnimation(options.duration ?? 0);
      const properties = Object.keys(keyframes).filter((key) => key !== "offset" && key !== "easing");
      const first = properties.length ? (keyframes[properties[0]] as unknown[] | undefined)?.[0] : undefined;
      started.push({ element: this, properties, from: first, delay: options.delay ?? 0, duration: options.duration ?? 0, easing: options.easing ?? "", animation, blurred: scrimBlurred() });
      return animation;
    },
  });
  // What runs on an element (and inside it, with `subtree`): the moves handed over above that have not finished, and
  // a transition a test armed.
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    writable: true,
    value(this: Element, options: { subtree?: boolean } = {}) {
      const on = (element: Element) => element === this || (options.subtree === true && this.contains(element));
      const moves = started.filter((s) => on(s.element) && (s.animation.playState === "running" || s.animation.playState === "paused")).map((s) => s.animation);
      return [...moves, ...[...transitions].filter(([element]) => on(element)).map(([, transition]) => transition)];
    },
  });
});

// A test that fails while it holds moves leaves none held for the next.
afterEach(() => releaseMoves());

afterAll(() => {
  if (!hadAnimate) delete (Element.prototype as { animate?: unknown }).animate;
  if (!hadGetAnimations) delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
});

function faces(count: number) {
  return Array.from({ length: count }, (_, i) => (
    <div key={`r${i + 1}`} id={`r${i + 1}`}>
      Site {i + 1}
    </div>
  ));
}

/** The moves handed to the browser since `from`, on the fan's anchor and cards. */
/** A card's open control, which says whether the card is open (lane cards-a11y). */
const openOf = (card: Element | null | undefined) => card?.querySelector(":scope > .uc-rcard-open") as HTMLElement;
const fanMoves = (from: number) => started.slice(from).filter((s) => s.element.matches(".uc-fan-card, .uc-fan-anchor"));

/** Every fan move carries transform or opacity only, starts at once (no delay) and with one timing per property. */
function expectOneCompositorMove(moves: Started[]) {
  expect(moves.length).toBeGreaterThan(0);
  for (const move of moves) {
    expect(move.properties.every((p) => p === "transform" || p === "opacity"), `${move.element.className} animates ${move.properties.join(", ")}`).toBe(true);
    expect(Math.abs(move.delay)).toBe(0);
  }
  for (const property of ["transform", "opacity"]) {
    const same = moves.filter((m) => m.properties.includes(property));
    expect(new Set(same.map((m) => `${m.duration}|${m.easing}`)).size).toBeLessThanOrEqual(1);
    // Started in one frame: Motion gives every animation it starts in a frame that frame's time.
    expect(new Set(same.map((m) => m.animation.startTime)).size).toBeLessThanOrEqual(1);
  }
}

describe("CardStack's motion (DECISIONS 83)", () => {
  for (const count of [3, 12, 20]) {
    it(`opens, leafs and closes ${count} cards with transform and opacity only, on the compositor, all at once`, async () => {
      const view = render(
        <CardStack {...host("stack")} label={`${count} sites`}>
          {faces(count)}
        </CardStack>,
      );
      const deck = screen.getByRole("button", { name: `Open ${count} sites, ${count} cards` });

      let from = started.length;
      fireEvent.click(deck);
      const dialog = await screen.findByRole("dialog", { name: `${count} sites` });
      const cards = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")];
      expect(cards).toHaveLength(count);
      // The open: the anchor and every card move, each as one transform the browser runs.
      await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(count + 1));
      const open = fanMoves(from);
      expectOneCompositorMove(open);
      expect(new Set(open.filter((m) => m.properties.includes("transform")).map((m) => m.element))).toEqual(new Set([dialog.querySelector(".uc-fan-anchor"), ...cards]));
      // Each card leaves from where the deck draws it: mounted on its deck pose, never first moved to the top card's.
      const deckCards = [...(deck.closest(".uc-deck") as HTMLElement).querySelectorAll<HTMLElement>(".uc-rcard")];
      cards.forEach((card, i) => expect(open.find((m) => m.element === card && m.properties.includes("transform"))?.from).toBe(deckCards[i].style.transform));
      // A card at rest in the fan is where it lands: its transform is the pose, written once, never a per-frame value.
      await waitFor(() => expect(open.every((m) => m.animation.playState === "finished" || m.animation.playState === "idle")).toBe(true));
      for (const card of cards) expect(card.style.transform).toMatch(/^translate\(-?[\d.]+px, -?[\d.]+px\) rotate\(-?[\d.]+deg\)$/);

      // Leafing: a face opened to the reading surface moves; the others fade; then it is put back.
      from = started.length;
      const middle = cards[Math.floor(count / 2)];
      fireEvent.click(middle);
      expect(openOf(middle)).toHaveAttribute("aria-pressed", "true");
      await waitFor(() => expect(fanMoves(from).some((m) => m.element === middle && m.properties.includes("transform"))).toBe(true));
      if (count > 1) await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("opacity"))).toHaveLength(count - 1));
      expectOneCompositorMove(fanMoves(from));
      from = started.length;
      fireEvent.keyDown(window, { key: "Escape" });
      expect(openOf(middle)).toHaveAttribute("aria-pressed", "false");
      await waitFor(() => expect(fanMoves(from).some((m) => m.element === middle && m.properties.includes("transform"))).toBe(true));
      expectOneCompositorMove(fanMoves(from));

      // The close: every card and the anchor go back to the deck in one move.
      await new Promise((resolve) => setTimeout(resolve, 40));
      from = started.length;
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(count + 1));
      expectOneCompositorMove(fanMoves(from));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
      view.unmount();
    });
  }

  it("opens through a press (the fan built on the pointer-down, shown by the click) with the same one move from the deck", async () => {
    // jsdom has no PointerEvent; React hands the handler a mouse event with the pointer's fields.
    const hadPointer = "PointerEvent" in window;
    if (!hadPointer) {
      (window as unknown as { PointerEvent: unknown }).PointerEvent = class extends MouseEvent {
        isPrimary = true;
        pointerId = 1;
      };
    }
    try {
      const view = render(
        <CardStack {...host("stack")} label="12 sites">
          {faces(12)}
        </CardStack>,
      );
      const deck = screen.getByRole("button", { name: "Open 12 sites, 12 cards" });
      let from = started.length;
      fireEvent.pointerDown(deck, { button: 0 });
      // Built where the deck lies, and nothing moved: the fan's cards mount on their deck poses.
      const built = [...document.querySelectorAll<HTMLElement>(".uc-overlay .uc-fan-card")];
      expect(built).toHaveLength(12);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fanMoves(from)).toEqual([]);
      from = started.length;
      fireEvent.pointerUp(deck, { button: 0 });
      fireEvent.click(deck);
      const dialog = await screen.findByRole("dialog", { name: "12 sites" });
      const cards = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")];
      expect(cards).toEqual(built);
      await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(13));
      const open = fanMoves(from);
      expectOneCompositorMove(open);
      const deckCards = [...(deck.closest(".uc-deck") as HTMLElement).querySelectorAll<HTMLElement>(".uc-rcard")];
      cards.forEach((card, i) => expect(open.find((m) => m.element === card && m.properties.includes("transform"))?.from).toBe(deckCards[i].style.transform));
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
      view.unmount();
    } finally {
      if (!hadPointer) delete (window as unknown as { PointerEvent?: unknown }).PointerEvent;
    }
  });

  it("reads none of the deck's layout while the fan is open: only in the press that opens it", async () => {
    const view = render(
      <CardStack {...host("stack")} label="12 sites">
        {faces(12)}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 12 sites, 12 cards" });
    const original = window.getComputedStyle;
    let deckReads = 0;
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      if (deck.closest(".uc-deck")?.contains(element)) deckReads += 1;
      return original.call(window, element, pseudo);
    }) as typeof window.getComputedStyle;
    try {
      // The press measures the deck's faces, so the fan's cards are as tall as the deck's.
      fireEvent.click(deck);
      expect(deckReads).toBeGreaterThan(0);
      deckReads = 0;
      const dialog = await screen.findByRole("dialog");
      await new Promise((resolve) => setTimeout(resolve, 80));
      const card = dialog.querySelectorAll<HTMLElement>(".uc-fan-card")[3];
      fireEvent.click(card);
      await new Promise((resolve) => setTimeout(resolve, 40));
      fireEvent.keyDown(window, { key: "Escape" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(deckReads).toBe(0);
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    } finally {
      window.getComputedStyle = original;
    }
    view.unmount();
  });

  /** The fan's moves in flight now. */
  const moving = () => started.filter((s) => s.element.matches(".uc-fan-card, .uc-fan-anchor") && s.element.isConnected && s.animation.playState === "running");
  /** Every change of the scrim's blur, with the number of fan moves in flight when it happened. */
  function watchBlur(scrim: Element) {
    const changes: Array<{ on: boolean; moving: number }> = [];
    const observer = new MutationObserver(() => changes.push({ on: scrim.hasAttribute("data-blur"), moving: moving().length }));
    observer.observe(scrim, { attributes: true, attributeFilter: ["data-blur"] });
    return { changes, stop: () => observer.disconnect() };
  }

  it("blurs the scrim only while the fan stands still: the blur arrives once every card has landed and leaves before any goes back (DECISIONS 87)", async () => {
    const view = render(
      <CardStack {...host("stack")} label="12 sites">
        {faces(12)}
      </CardStack>,
    );
    let from = started.length;
    fireEvent.click(screen.getByRole("button", { name: "Open 12 sites, 12 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "12 sites" });
    const scrim = dialog.querySelector(".uc-overlay-scrim") as HTMLElement;
    const blur = watchBlur(scrim);

    // The open: the tint fades in with the move and every move starts over a scrim with no blur.
    await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(13));
    expect(fanMoves(from).every((m) => !m.blurred)).toBe(true);
    expect(started.slice(from).some((m) => m.element === scrim && m.properties.includes("opacity"))).toBe(true);
    // The blur arrives once the fan has landed, every card with it.
    await waitFor(() => expect(scrim).toHaveAttribute("data-blur"));
    expect(blur.changes).toEqual([{ on: true, moving: 0 }]);

    // Leafing moves a card over a blur that stays as it is: no blur change, so no backdrop-filter transition, while it moves.
    from = started.length;
    const card = dialog.querySelectorAll<HTMLElement>(".uc-fan-card")[5];
    fireEvent.click(card);
    await waitFor(() => expect(fanMoves(from).some((m) => m.element === card && m.properties.includes("transform"))).toBe(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(blur.changes).toHaveLength(1);

    // The close: the blur leaves first, and nothing moves until its transition has finished.
    const leaving = armTransition(scrim);
    from = started.length;
    fireEvent.keyDown(window, { key: "Escape" });
    expect(scrim).not.toHaveAttribute("data-blur");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fanMoves(from)).toEqual([]);
    // A second Esc while it leaves changes nothing.
    fireEvent.keyDown(window, { key: "Escape" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fanMoves(from)).toEqual([]);
    leaving.end();
    await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(13));
    expect(fanMoves(from).every((m) => !m.blurred)).toBe(true);
    expectOneCompositorMove(fanMoves(from));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    // The blur changed twice, on and off, each time with no card in motion.
    expect(blur.changes).toEqual([
      { on: true, moving: 0 },
      { on: false, moving: 0 },
    ]);
    // Nor is the fan kept built, hidden, after it has closed: the next open builds it again (DECISIONS 87).
    expect(document.querySelector(".uc-overlay")).toBeNull();
    blur.stop();
    view.unmount();
  });

  it("keeps an opened card where it is on Choose until the blur has left, then sends it back with the rest", async () => {
    const view = render(
      <CardStack {...host("stack")} label="8 sites" choose action={{ event: { name: "pick" } }}>
        {faces(8)}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 8 sites, 8 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "8 sites" });
    const scrim = dialog.querySelector(".uc-overlay-scrim") as HTMLElement;
    await waitFor(() => expect(scrim).toHaveAttribute("data-blur"));
    const card = dialog.querySelectorAll<HTMLElement>(".uc-fan-card")[3];
    const opening = started.length;
    // The card's opening move is held in flight until Choose is pressed: left to land by itself, it could land before
    // the look below (once in ten runs of this file alone, 27 Nov 2026).
    holdMoves();
    fireEvent.click(card);
    await waitFor(() => expect(fanMoves(opening).some((m) => m.element === card)).toBe(true));
    const blur = watchBlur(scrim);
    const leaving = armTransition(scrim);
    const from = started.length;
    // Pressed while the card is still opening: it lands first, and only then does the blur leave.
    expect(moving().length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    expect(scrim).toHaveAttribute("data-blur");
    releaseMoves();
    await waitFor(() => expect(scrim).not.toHaveAttribute("data-blur"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Still opened, and nothing has moved: putting it back first would move it under a blur that is leaving.
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    expect(fanMoves(from)).toEqual([]);
    leaving.end();
    await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("transform"))).toHaveLength(9));
    expect(fanMoves(from).every((m) => !m.blurred)).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(blur.changes).toEqual([{ on: false, moving: 0 }]);
    blur.stop();
    view.unmount();
  });

  /** A comma-separated list split at its own commas, not those inside brackets (`:is(a, b)`, `cubic-bezier(…)`). */
  const topLevel = (list: string) => list.split(/,(?![^(]*\))/);

  it("gives the scrim its blur only in the blurred state, with a transition of the blur alone, and none under reduced motion", () => {
    const styles = path.resolve(__dirname, "../styles");
    const css = ["components.css", "motion.css"].map((file) => readFileSync(path.join(styles, file), "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
    const scrims = rules.filter(({ selector }) => /\.uc-overlay-scrim/.test(selector));
    expect(scrims.length).toBeGreaterThan(0);
    for (const { selector, body } of scrims) {
      // A backdrop filter on the scrim only where it is blurred: never while it fades in or out with a move.
      if (/(^|[;\s])(-webkit-)?backdrop-filter\s*:/.test(body)) expect(selector).toMatch(/\[data-blur\]/);
      // What it transitions is the blur alone (its tint's opacity is the move's own, handed to the compositor).
      const property = body.match(/(?:^|[;\s])transition(?:-property)?\s*:([^;]*)/)?.[1];
      if (property && property.trim() !== "none") {
        for (const part of topLevel(property)) expect(part.trim().split(/\s+/)[0], selector).toMatch(/^(-webkit-)?backdrop-filter$/);
      }
    }
    expect(scrims.some(({ selector, body }) => /\[data-blur\]/.test(selector) && /backdrop-filter\s*:\s*blur\(14px\) saturate\(1\.1\)/.test(body))).toBe(true);
    // The blur leaves in about 80 ms (the operator's decision): the close's cards wait for it, so it stays short.
    const leaving = scrims.find(({ selector, body }) => !/\[data-blur\]/.test(selector) && /(^|[;\s])transition\s*:/.test(body) && !/transition\s*:\s*none/.test(body));
    const seconds = [...(leaving?.body.matchAll(/(\d*\.?\d+)(m?s)\b/g) ?? [])].map(([, value, unit]) => (unit === "ms" ? Number(value) / 1000 : Number(value)));
    expect(seconds.length).toBeGreaterThan(0);
    expect(Math.max(...seconds)).toBeLessThanOrEqual(0.08);
    // Under reduced motion the blur comes and goes with the tint, at once: no transition in either state.
    const reduced = [...css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g)].map(([, block]) => block).join("\n");
    const still = [...reduced.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, selector, body]) => /\.uc-overlay-scrim/.test(selector) && /transition\s*:\s*none/.test(body));
    const states = still.flatMap(([, selector]) => topLevel(selector)).filter((part) => /\.uc-overlay-scrim/.test(part));
    expect(states.some((part) => /\[data-blur\]/.test(part))).toBe(true);
    expect(states.some((part) => !/\[data-blur\]/.test(part))).toBe(true);
  });

  it("gives the deck's and the fan's cards no transition, animation, filter or will-change in the stylesheets", () => {
    // Motion moves them; a CSS transition on a moving card (box-shadow, filter, transform) would be drawn every frame
    // of every move on the main thread, and fight Motion's own values.
    const styles = path.resolve(__dirname, "../styles");
    const css = ["components.css", "motion.css", "surfaces.css"].map((file) => readFileSync(path.join(styles, file), "utf8")).join("\n");
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
    const moving = rules.filter(({ selector }) =>
      selector
        .split(",")
        .map((part) => part.trim())
        .some((part) => /\.uc-(rcard|fan-card|fan-anchor)(?![\w-])(?:\[[^\]]*\])*$/.test(part)),
    );
    expect(moving.length).toBeGreaterThan(0);
    for (const { selector, body } of moving) {
      expect(body, selector).not.toMatch(/(^|[;\s])(transition|animation|filter|backdrop-filter|will-change)\s*:/);
    }
  });
});

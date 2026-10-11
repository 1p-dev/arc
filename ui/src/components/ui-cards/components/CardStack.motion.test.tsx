/**
 * The fan's motion holds its frame rate whatever the count (DECISIONS 83, lane cards-fan-motion): the moving faces
 * carry transform and opacity only, handed to the browser to run on the compositor, every card's move starts in one
 * frame with one timing (no stagger that grows with the count), and nothing reads the deck's layout while the fan is
 * open. jsdom has no Web Animations, so the browser's `Element.animate` is stood in for here: Motion hands it an
 * accelerated value (a transform string, an opacity) and keeps everything else on its own frame loop, so what reaches
 * it is what the compositor would run. Measured in a real Chrome by ui/dev-cards/gallery-fan-motion.measure.mjs.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

type Started = { element: Element; properties: string[]; from: unknown; delay: number; duration: number; easing: string; animation: FakeAnimation };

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
  private timer: ReturnType<typeof setTimeout>;
  constructor(duration: number) {
    this.finished = new Promise((resolve) => (this.done = resolve));
    this.effect = { getComputedTiming: () => ({ duration }), updateTiming: () => undefined };
    // A move lands in a few milliseconds here; what is checked is what was handed over, not how long it ran.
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

beforeAll(() => {
  // Installed before anything in this file animates: Motion decides once whether the browser can run its moves.
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value(this: Element, keyframes: Record<string, unknown>, options: { delay?: number; duration?: number; easing?: string } = {}) {
      const animation = new FakeAnimation(options.duration ?? 0);
      const properties = Object.keys(keyframes).filter((key) => key !== "offset" && key !== "easing");
      const first = properties.length ? (keyframes[properties[0]] as unknown[] | undefined)?.[0] : undefined;
      started.push({ element: this, properties, from: first, delay: options.delay ?? 0, duration: options.duration ?? 0, easing: options.easing ?? "", animation });
      return animation;
    },
  });
});

afterAll(() => {
  if (!hadAnimate) delete (Element.prototype as { animate?: unknown }).animate;
});

function faces(count: number) {
  return Array.from({ length: count }, (_, i) => (
    <div key={`r${i + 1}`} id={`r${i + 1}`}>
      Site {i + 1}
    </div>
  ));
}

/** The moves handed to the browser since `from`, on the fan's anchor and cards. */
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
      const deck = screen.getByRole("button", { name: `Open ${count} sites` });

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
      const deckCards = [...deck.querySelectorAll<HTMLElement>(".uc-rcard")];
      cards.forEach((card, i) => expect(open.find((m) => m.element === card && m.properties.includes("transform"))?.from).toBe(deckCards[i].style.transform));
      // A card at rest in the fan is where it lands: its transform is the pose, written once, never a per-frame value.
      await waitFor(() => expect(open.every((m) => m.animation.playState === "finished" || m.animation.playState === "idle")).toBe(true));
      for (const card of cards) expect(card.style.transform).toMatch(/^translate\(-?[\d.]+px, -?[\d.]+px\) rotate\(-?[\d.]+deg\)$/);

      // Leafing: a face opened to the reading surface moves; the others fade; then it is put back.
      from = started.length;
      const middle = cards[Math.floor(count / 2)];
      fireEvent.click(middle);
      expect(middle).toHaveAttribute("aria-pressed", "true");
      await waitFor(() => expect(fanMoves(from).some((m) => m.element === middle && m.properties.includes("transform"))).toBe(true));
      if (count > 1) await waitFor(() => expect(fanMoves(from).filter((m) => m.properties.includes("opacity"))).toHaveLength(count - 1));
      expectOneCompositorMove(fanMoves(from));
      from = started.length;
      fireEvent.keyDown(window, { key: "Escape" });
      expect(middle).toHaveAttribute("aria-pressed", "false");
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
      const deck = screen.getByRole("button", { name: "Open 12 sites" });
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
      const deckCards = [...deck.querySelectorAll<HTMLElement>(".uc-rcard")];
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
    const deck = screen.getByRole("button", { name: "Open 12 sites" });
    const original = window.getComputedStyle;
    let deckReads = 0;
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      if (deck.contains(element)) deckReads += 1;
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

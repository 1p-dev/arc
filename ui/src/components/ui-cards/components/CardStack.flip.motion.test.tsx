/**
 * The turn of a deck's opened card (DECISIONS 88) moves transform alone, on the compositor: two quarter-turns of the
 * card's turning box (its surface, its side and its marks), rotateY 0 to 90° easing in and -90° to 0 easing out, 150 ms each, the perspective inside the
 * transform string as the fan's poses carry theirs, and nothing left on the box once it has turned (no rotateY at rest).
 * jsdom has no Web Animations, so the browser's `Element.animate` is stood in for, as CardStack.motion.test.tsx does:
 * the turn hands it what the compositor runs.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import CardStack from "./CardStack";
import { host } from "./test-host-b";

type Started = { element: Element; keyframes: Keyframe[] | Record<string, unknown>; duration: number; easing: string; fill: string };
const started: Started[] = [];
const hadAnimate = Object.hasOwn(Element.prototype, "animate");

/** A Web Animation as far as Motion uses one: it finishes on its own a moment later. */
class FakeAnimation {
  currentTime: number | null = 0;
  startTime: number | null = null;
  playbackRate = 1;
  playState = "running";
  onfinish: (() => void) | null = null;
  finished: Promise<void>;
  effect: { getComputedTiming: () => { duration: number }; updateTiming: () => void };
  private done!: () => void;
  constructor(duration: number) {
    this.finished = new Promise((resolve) => (this.done = resolve));
    this.effect = { getComputedTiming: () => ({ duration }), updateTiming: () => undefined };
    setTimeout(() => this.finish(), 15);
  }
  finish() {
    if (this.playState === "finished") return;
    this.playState = "finished";
    this.onfinish?.();
    this.done();
  }
  cancel() {
    this.playState = "idle";
  }
  pause() {}
  play() {}
  commitStyles() {}
}

beforeAll(() => {
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value(this: Element, keyframes: Keyframe[] | Record<string, unknown>, options: { duration?: number; easing?: string; fill?: string } = {}) {
      started.push({ element: this, keyframes, duration: options.duration ?? 0, easing: options.easing ?? "", fill: options.fill ?? "none" });
      return new FakeAnimation(options.duration ?? 0);
    },
  });
});
afterAll(() => {
  if (!hadAnimate) delete (Element.prototype as { animate?: unknown }).animate;
});

describe("the turn of an opened card", () => {
  it("is two quarter-turns of transform alone, the face swapped edge-on, and leaves no rotateY at rest", async () => {
    const fronts = ["a", "b"].map((id) => (
      <div key={id} id={id}>
        Front {id}
      </div>
    ));
    const backs = ["a", "b"].map((id) => (
      <div key={`${id}-back`} id={`${id}-back`}>
        Back {id}
      </div>
    ));
    render(
      <CardStack {...host("deck")} label="Words" back={backs} action={{ event: { name: "done" } }} onChange={() => {}} value={{}}>
        {fronts}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Words, 2 cards" }));
    await screen.findByRole("dialog");
    const card = document.querySelector<HTMLElement>(".uc-fan-card[data-turn]") as HTMLElement;
    const box = card.querySelector<HTMLElement>(".uc-rcard-turn") as HTMLElement;
    const from = started.length;
    fireEvent.click(card);
    await within(card).findByText("Back a");
    await waitFor(() => expect(started.slice(from).filter((s) => s.element === box)).toHaveLength(2));
    const turns = started.slice(from).filter((s) => s.element === box);
    for (const turn of turns) {
      expect((turn.keyframes as Keyframe[]).every((frame) => Object.keys(frame).join() === "transform")).toBe(true);
      expect(turn.duration).toBe(150);
    }
    expect(turns.map((turn) => (turn.keyframes as Keyframe[]).map((frame) => frame.transform))).toEqual([
      ["perspective(900px) rotateY(0deg)", "perspective(900px) rotateY(90deg)"],
      ["perspective(900px) rotateY(-90deg)", "perspective(900px) rotateY(0deg)"],
    ]);
    expect(turns.map((turn) => turn.easing)).toEqual(["ease-in", "ease-out"]);
    // The first holds the card edge-on while its side is swapped; the second keeps nothing once it ends.
    expect(turns.map((turn) => turn.fill)).toEqual(["forwards", "none"]);
    await waitFor(() => expect(box.style.transform).toBe(""));
    expect(card.getAttribute("style") ?? "").not.toMatch(/rotateY/);
  });
});

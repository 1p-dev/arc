/**
 * The Web Animations moves of motion.waapi.test.tsx under reduced motion (dev-skill ui-motion): a tab's panel and a
 * form's step only fade, with no slide, as they did on Motion. A file of its own because Motion reads the reduced-motion
 * preference once per module.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import FormFlow from "./FormFlow";
import Tabs from "./Tabs";
import { host } from "./test-host";
import { host as hostB } from "./test-host-b";

class FakeAnimation {
  playState: "running" | "finished" | "idle" = "running";
  finished: Promise<void>;
  private done!: () => void;
  constructor() {
    this.finished = new Promise((resolve) => (this.done = resolve));
  }
  finish() {
    this.playState = "finished";
    this.done();
  }
  commitStyles() {}
  cancel() {
    this.playState = "idle";
  }
}

type Started = { element: Element; keyframes: Record<string, unknown>; options: KeyframeAnimationOptions; animation: FakeAnimation };
const started: Started[] = [];
const hadAnimate = Object.hasOwn(Element.prototype, "animate");

beforeAll(() => {
  const plain = window.matchMedia;
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value(this: Element, keyframes: Record<string, unknown>, options: KeyframeAnimationOptions = {}) {
      const animation = new FakeAnimation();
      started.push({ element: this, keyframes, options, animation });
      return animation;
    },
  });
});
afterAll(() => {
  if (!hadAnimate) delete (Element.prototype as { animate?: unknown }).animate;
});

const movesOn = (from: number, element: Element) => started.slice(from).filter((s) => s.element === element);

describe("under reduced motion", () => {
  it("a tab's panel fades in over 160 ms and does not slide", () => {
    render(
      <Tabs {...host()} tabs={[{ title: "This week" }, { title: "Next week" }]}>
        <p>Plan one</p>
        <p>Plan two</p>
      </Tabs>,
    );
    const from = started.length;
    fireEvent.mouseDown(screen.getAllByRole("tab")[1], { button: 0 });
    const moves = movesOn(from, screen.getByText("Plan two").parentElement as HTMLElement);
    expect(moves.map((s) => [s.keyframes, s.options])).toEqual([[{ opacity: [0, 1] }, { duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }]]);
  });

  it("a form's steps fade over 120 ms on ease-out, with no slide and nothing written to their transform", async () => {
    render(
      <FormFlow {...hostB("f")} action={{ event: { name: "submit" } }}>
        <div>
          <input aria-label="Where" />
        </div>
        <div>
          <p>Review</p>
        </div>
      </FormFlow>,
    );
    const step = (text: string) => screen.getByText(text).closest(".uc-form-step") as HTMLElement;
    const first = () => screen.getByRole("textbox", { name: "Where", hidden: true }).closest(".uc-form-step") as HTMLElement;
    const from = started.length;
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const [arriving] = movesOn(from, step("Review"));
    const [leaving] = movesOn(from, first());
    expect(arriving.keyframes).toEqual({ opacity: ["0", "1"] });
    expect(Object.keys(leaving.keyframes)).toEqual(["opacity"]);
    for (const slide of [arriving, leaving]) expect(slide.options).toEqual({ duration: 120, easing: "ease-out" });
    expect(step("Review").style.opacity).toBe("1");
    expect(first().style.opacity).toBe("0");
    for (const el of [step("Review"), first()]) expect(el.style.transform).toBe("");
    await act(async () => leaving.animation.finish());
    await waitFor(() => expect(first()).toHaveAttribute("hidden"));
  });
});

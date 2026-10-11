/**
 * No card calls Motion's `animate` (planning/ui-cards/lanes/room.md): its subject and sequence layers were about 2.5 KB
 * gzip of the cards chunk, and Motion's core is loaded by the chat page anyway. A number the main thread writes every
 * frame (a measured height, the pill's width, a label's roll, the viewer's pose) runs on `tween`, Motion's own value
 * animation beneath `animate`, frame for frame the same; a move the compositor can draw (a tab's panel, a form's step)
 * runs on the Web Animations API, a spring handed over as Motion hands one to the browser. jsdom has no Web
 * Animations, so `Element.animate` is stood in for and records what each move was given; it is installed before
 * anything here asks whether the browser can run `linear()`, which Motion decides once.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { animate, cancelFrame, frame, generateLinearEasing, spring } from "framer-motion";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import FormFlow from "./FormFlow";
import { EASE_CSS, SPRING_BODY, SPRING_QUICK, SPRING_STEP, springTiming, tween } from "./motion";
import Tabs from "./Tabs";
import { host } from "./test-host";
import { host as hostB } from "./test-host-b";

/** A Web Animation as far as the cards use one: it runs until the test finishes it, and can be stopped where it is. */
class FakeAnimation {
  playState: "running" | "finished" | "idle" = "running";
  startTime: number | null = null;
  finished: Promise<void>;
  commitStyles = vi.fn();
  private done!: () => void;
  private fail!: (error: Error) => void;
  constructor() {
    this.finished = new Promise((resolve, reject) => {
      this.done = resolve;
      this.fail = reject;
    });
    // A cancel rejects it, and the browser marks that rejection handled (Web Animations, "cancel an animation").
    this.finished.catch(() => undefined);
  }
  finish() {
    this.playState = "finished";
    this.done();
  }
  cancel = vi.fn(() => {
    if (this.playState === "running") this.fail(new DOMException("cancelled", "AbortError"));
    this.playState = "idle";
  });
}

type Started = { element: Element; keyframes: Record<string, unknown>; options: KeyframeAnimationOptions; animation: FakeAnimation };
const started: Started[] = [];
const hadAnimate = Object.hasOwn(Element.prototype, "animate");

beforeAll(() => {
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

describe("a number moved on the main thread", () => {
  it("runs frame for frame as Motion's animate ran it, and calls onComplete once, in a microtask after its last frame", async () => {
    const runs = { tween: [] as string[], animate: [] as string[] };
    const mark = () => {
      runs.tween.push("frame");
      runs.animate.push("frame");
    };
    frame.postRender(mark, true);
    tween(60, 84, { ...SPRING_QUICK, onUpdate: (v) => runs.tween.push(`at ${v}`), onComplete: () => runs.tween.push("done") });
    animate(60, 84, { ...SPRING_QUICK, onUpdate: (v) => runs.animate.push(`at ${v}`), onComplete: () => runs.animate.push("done") });
    await waitFor(() => expect(runs.tween).toContain("done"), { timeout: 3000 });
    await waitFor(() => expect(runs.animate).toContain("done"), { timeout: 3000 });
    cancelFrame(mark);
    const until = (list: string[]) => list.slice(0, list.indexOf("done") + 1);
    expect(until(runs.tween)).toEqual(until(runs.animate));
    // It moved over several frames and landed on its end, in the frame before `onComplete`.
    expect(runs.tween.filter((entry) => entry.startsWith("at ")).length).toBeGreaterThan(3);
    expect(until(runs.tween).slice(-3)).toEqual(["at 84", "frame", "done"]);
    expect(runs.tween.filter((entry) => entry === "done")).toHaveLength(1);
  });

  it("stops where it is: nothing written after stop(), and no onComplete", async () => {
    const seen: number[] = [];
    const onComplete = vi.fn();
    const move = tween(0, 100, { ...SPRING_BODY, onUpdate: (v) => seen.push(v), onComplete });
    await waitFor(() => expect(seen.length).toBeGreaterThan(2));
    move.stop();
    const at = seen.length;
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(seen).toHaveLength(at);
    expect(seen.at(-1)).toBeLessThan(100);
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe("a spring handed to the browser", () => {
  it("is Motion's own conversion: the spring's curve as linear(), over the time it takes to settle", () => {
    const timing = springTiming(SPRING_STEP);
    // What Motion hands the browser for a spring it runs there (an opacity, say).
    const native = spring.applyToOptions!({ ...SPRING_STEP }) as { duration: number; ease: (p: number) => number };
    expect(timing).toEqual({ duration: native.duration, easing: generateLinearEasing(native.ease, native.duration) });
    const curve = spring({ ...SPRING_STEP, keyframes: [0, 100] });
    expect(curve.next(timing.duration as number).done).toBe(true);
    const points = String(timing.easing).slice("linear(".length, -1).split(", ").map(Number);
    expect(points[0]).toBe(0);
    expect(points.at(-1)).toBe(1);
    expect(points[Math.floor(points.length / 4)]).toBeGreaterThan(0.5);
  });
});

describe("a tab's panel", () => {
  const TABS = [{ title: "This week" }, { title: "Next week" }, { title: "Week after" }];
  const draw = () =>
    render(
      <Tabs {...host()} tabs={TABS}>
        <p>Plan one</p>
        <p>Plan two</p>
        <p>Plan three</p>
      </Tabs>,
    );
  const body = (text: string) => screen.getByText(text).parentElement as HTMLElement;

  it("fades in on the compositor from the side it comes from, over 160 ms on the cards' ease, leaving nothing on it", () => {
    draw();
    const tabs = screen.getAllByRole("tab");
    let from = started.length;
    const pressed = performance.now();
    fireEvent.mouseDown(tabs[2], { button: 0 });
    const right = movesOn(from, body("Plan three"));
    expect(right).toHaveLength(1);
    // Timed from the press, as Motion timed it, not from the first frame drawn.
    expect(right[0].animation.startTime).toBeGreaterThanOrEqual(pressed);
    expect(right[0].animation.startTime).toBeLessThanOrEqual(performance.now());
    expect(right[0].keyframes).toEqual({ opacity: [0, 1], transform: ["translateX(10px)", "none"] });
    expect(right[0].options).toEqual({ duration: 160, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    expect(EASE_CSS).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    act(() => right[0].animation.finish());
    from = started.length;
    fireEvent.mouseDown(tabs[0], { button: 0 });
    const left = movesOn(from, body("Plan one"));
    expect(left.map((s) => s.keyframes.transform)).toEqual([["translateX(-10px)", "none"]]);
    // Nothing of a fade is written to a panel.
    for (const text of ["Plan one", "Plan three"]) expect(body(text).getAttribute("style")).toBeNull();
  });

  it("stops a fade that another choice interrupts", () => {
    draw();
    const tabs = screen.getAllByRole("tab");
    const from = started.length;
    fireEvent.mouseDown(tabs[1], { button: 0 });
    const fade = movesOn(from, body("Plan two"))[0];
    fireEvent.mouseDown(tabs[2], { button: 0 });
    expect(fade.animation.cancel).toHaveBeenCalled();
    expect(movesOn(from, body("Plan three"))).toHaveLength(1);
  });
});

describe("a form's steps", () => {
  const submit = { event: { name: "submit", context: { form: "trip" } } };
  const draw = () =>
    render(
      <FormFlow {...hostB("f")} action={submit}>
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

  it("slide on the compositor with the step spring, each drawn where its slide ends, the leaving one hidden once it has run", async () => {
    draw();
    const from = started.length;
    const pressed = performance.now();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const [arriving] = movesOn(from, step("Review"));
    const [leaving] = movesOn(from, first());
    for (const slide of [arriving, leaving]) {
      expect(slide.animation.startTime).toBeGreaterThanOrEqual(pressed);
      expect(slide.animation.startTime).toBeLessThanOrEqual(performance.now());
    }
    const timing = springTiming(SPRING_STEP);
    expect(arriving.keyframes).toEqual({ opacity: ["0", "1"], transform: ["translateX(110%)", "none"] });
    expect(arriving.options).toEqual(timing);
    expect((leaving.keyframes.opacity as unknown[])[1]).toBe("0");
    expect((leaving.keyframes.transform as unknown[])[1]).toBe("translateX(-110%)");
    expect(leaving.options).toEqual(timing);
    // Each step's own style is where its slide ends, as Motion left it.
    expect(step("Review").style.opacity).toBe("1");
    expect(step("Review").style.transform).toBe("none");
    expect(first().style.opacity).toBe("0");
    expect(first().style.transform).toBe("translateX(-110%)");
    // The leaving step is drawn, inert, until its slide has run, and then hidden.
    expect(first()).not.toHaveAttribute("hidden");
    expect(first()).toHaveAttribute("inert");
    await act(async () => leaving.animation.finish());
    await waitFor(() => expect(first()).toHaveAttribute("hidden"));
    expect(arriving.animation.cancel).not.toHaveBeenCalled();
  });

  it("stops a slide where it is when the person turns back, and slides back from there", () => {
    draw();
    let from = started.length;
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const [arriving] = movesOn(from, step("Review"));
    const [leaving] = movesOn(from, first());
    from = started.length;
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    for (const slide of [arriving, leaving]) {
      expect(slide.animation.commitStyles).toHaveBeenCalled();
      expect(slide.animation.cancel).toHaveBeenCalled();
    }
    expect(movesOn(from, first())[0].keyframes).toEqual({ opacity: ["0", "1"], transform: ["translateX(-110%)", "none"] });
    expect((movesOn(from, step("Review"))[0].keyframes.transform as unknown[])[1]).toBe("translateX(110%)");
  });

  it("moves at once for a key (DECISIONS 51): nothing slides, and both steps are drawn at rest", () => {
    draw();
    const from = started.length;
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Where" }), { key: "Enter" });
    expect(started.slice(from).filter((s) => s.element.classList.contains("uc-form-step"))).toEqual([]);
    expect(step("Review").style.opacity).toBe("1");
    expect(step("Review").style.transform).toBe("none");
    expect(first()).toHaveAttribute("hidden");
  });
});

describe("the cards' imports", () => {
  const root = path.resolve(__dirname, "..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const file = path.join(dir, name);
      return statSync(file).isDirectory() ? files(file) : /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [file] : [];
    });

  it("never name Motion's animate, which would bring its subject and sequence layers back into the chunk", () => {
    const all = files(root);
    expect(all.some((file) => file.endsWith("Tabs.tsx"))).toBe(true);
    const offenders = all.filter((file) => {
      const text = readFileSync(file, "utf8");
      return [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:framer-motion|motion|motion\/react)["']/g)].some((m) => /\b(animate|useAnimate|animateMini|useAnimateMini)\b/.test(m[1]));
    });
    expect(offenders.map((file) => path.relative(root, file))).toEqual([]);
  });
});

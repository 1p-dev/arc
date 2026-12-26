import { afterEach, describe, expect, it, vi } from "vitest";
import { createPointerHold } from "./pointer-hold";

/** jsdom has no PointerEvent and no `:hover`: the event is built by hand, and the button says whether it is hovered. */
function pointer(type: string, target: Element, at: { x: number; y: number }, pointerType = "mouse", pressed: MouseEventInit = {}) {
  const event = new MouseEvent(type, { bubbles: true, clientX: at.x, clientY: at.y, ...pressed });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  target.dispatchEvent(event);
}

function setup() {
  const content = document.createElement("div");
  content.innerHTML = "<p>words</p><button>Once</button>";
  document.body.append(content);
  const button = content.querySelector("button")!;
  let hovered = true;
  const matches = button.matches.bind(button);
  vi.spyOn(button, "matches").mockImplementation((selector: string) => (selector === ":hover" ? hovered : matches(selector)));
  const onRelease = vi.fn();
  const hold = createPointerHold(content, onRelease);
  return { content, button, hold, onRelease, slideAway: () => void (hovered = false) };
}

afterEach(() => void (document.body.innerHTML = ""));

describe("createPointerHold", () => {
  it("holds while the mouse rests on a button, and lets go when it leaves", () => {
    const { content, button, hold, onRelease } = setup();
    pointer("pointermove", button, { x: 5, y: 5 });
    expect(hold.held).toBe(true);
    pointer("pointermove", content.querySelector("p")!, { x: 5, y: 30 });
    expect(hold.held).toBe(false);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("holds while anything is pressed", () => {
    const { content, hold, onRelease } = setup();
    pointer("pointerdown", content.querySelector("p")!, { x: 1, y: 1 }, "touch");
    expect(hold.held).toBe(true);
    window.dispatchEvent(new Event("pointerup"));
    expect(hold.held).toBe(false);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("does not hold for a right-click, whose release may go to the system's menu", () => {
    const { content, hold } = setup();
    pointer("pointerdown", content.querySelector("p")!, { x: 1, y: 1 }, "mouse", { button: 2, buttons: 2 });
    expect(hold.held).toBe(false);
  });

  it("lets go of a press whose release the page never saw", () => {
    const { content, hold, onRelease } = setup();
    const words = content.querySelector("p")!;
    pointer("pointerdown", words, { x: 1, y: 1 }, "mouse", { buttons: 1 });
    pointer("pointermove", words, { x: 2, y: 1 }, "mouse", { buttons: 1 });
    expect(hold.held).toBe(true);
    pointer("pointermove", words, { x: 3, y: 1 });
    expect(hold.held).toBe(false);
    expect(onRelease).toHaveBeenCalledTimes(1);
  });

  it("does not hold for a button that slides under a still mouse, or out from under it", () => {
    const { content, button, hold, slideAway } = setup();
    pointer("pointermove", content.querySelector("p")!, { x: 5, y: 5 });
    pointer("pointermove", button, { x: 5, y: 5 });
    expect(hold.held).toBe(false);
    pointer("pointermove", button, { x: 6, y: 5 });
    expect(hold.held).toBe(true);
    slideAway();
    expect(hold.held).toBe(false);
  });
});

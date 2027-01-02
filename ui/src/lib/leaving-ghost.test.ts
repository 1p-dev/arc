import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLeaving, registerGhostLayer } from "./leaving-ghost";

/**
 * jsdom lays nothing out and animates nothing, so the boxes, `animate` and scrolling are stood in for. As in a browser,
 * an element holds a scroll position only while it is in the page.
 */
const SCROLL = ["scrollTop", "scrollLeft"] as const;
let off = () => {};
/** How far down and sideways a box is scrolled. */
const placeOf = (box: Element | null | undefined) => [box?.scrollTop, box?.scrollLeft];

function setup() {
  document.body.innerHTML =
    '<div id="thread" style="overflow-y: auto"><div id="card"><p>Asks</p><div id="text"><pre id="code"></pre></div></div></div><div id="layer"></div>';
  const at = (id: string) => document.getElementById(id)!;
  off = registerGhostLayer(at("thread"), { element: at("layer"), easing: () => true, left: () => 0 });
  return { card: at("card"), text: at("text"), code: at("code"), layer: at("layer") };
}

beforeEach(() => {
  for (const side of SCROLL) {
    const held = new WeakMap<Element, number>();
    Object.defineProperty(HTMLElement.prototype, side, {
      configurable: true,
      get(this: HTMLElement) {
        return held.get(this) ?? 0;
      },
      set(this: HTMLElement, to: number) {
        if (this.isConnected) held.set(this, to);
      },
    });
  }
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value: () => ({ onfinish: null, cancel: () => {} }),
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    top: 10,
    bottom: 50,
    left: 0,
    right: 300,
    width: 300,
    height: 40,
    x: 0,
    y: 10,
    toJSON: () => ({}),
  });
});

afterEach(() => {
  off();
  vi.restoreAllMocks();
  for (const name of [...SCROLL, "animate"]) Reflect.deleteProperty(HTMLElement.prototype, name);
  document.body.innerHTML = "";
});

describe("the copy of what leaves", () => {
  it("keeps the place its text was scrolled to, down and sideways", () => {
    const { card, text, code, layer } = setup();
    text.scrollTop = 240;
    code.scrollLeft = 75;
    const leaving = captureLeaving(card);
    // The answered card is gone from the page by the time its copy fades.
    card.remove();
    leaving?.fade(0);
    const copy = layer.firstElementChild;
    expect(placeOf(copy?.querySelector("div"))).toEqual([240, 0]);
    expect(placeOf(copy?.querySelector("pre"))).toEqual([0, 75]);
  });

  it("holds no secret that was typed, and the other fields as they were", () => {
    const { card, text, layer } = setup();
    text.innerHTML =
      '<input id="name"><input id="password" type="password"><div data-view="VaultField"><textarea id="block"></textarea><input type="checkbox" checked></div>';
    const typed = (id: string) => document.getElementById(id) as HTMLInputElement;
    typed("name").value = "The corner";
    typed("password").value = "typed-and-not-sent"; // secret-scan-ok: a test value
    typed("block").value = "typed-and-not-sent"; // secret-scan-ok: a test value
    captureLeaving(card)?.fade(0);
    const copied = [...layer.querySelectorAll<HTMLInputElement>("input, textarea")];
    expect(copied.map(({ value }) => value)).toEqual(["The corner", "", "", "on"]);
    // The page's own field is as it was: a card that is only drawn again keeps what was typed.
    expect(typed("password").value).toBe("typed-and-not-sent");
  });

  it("keeps the place of a box that leaves by itself", () => {
    const { text, layer } = setup();
    text.scrollTop = 90;
    captureLeaving(text)?.fade(0);
    expect(placeOf(layer.firstElementChild)).toEqual([90, 0]);
  });
});

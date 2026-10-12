/**
 * Presses that never overlap on a touch screen (live check 2026-10-12, recheck R13; hit-areas.ts). jsdom lays nothing
 * out, so each control's box is given here as the browser drew it, and the layer a control's `--uc-hit` describes is
 * read back from what was written: its box grown by the four insets. The gallery's probe in real Chrome
 * (ui/dev-cards/gallery-live-fixes-2.shoot.mjs, elementFromPoint on a 2 px grid round every control) is the other half.
 */
import { useRef } from "react";
import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { fitHitAreas, useHitAreas } from "./hit-areas";

type Rect = { left: number; top: number; right: number; bottom: number };
const boxes = new WeakMap<Element, Rect>();
const original = Element.prototype.getBoundingClientRect;

beforeEach(() => {
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const r = boxes.get(this) ?? { left: 0, top: 0, right: 0, bottom: 0 };
    return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r } as DOMRect;
  };
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = original;
  vi.unstubAllGlobals();
});

/** A control drawn at a box: `[left, top, width, height]`. */
function control(html: string, [left, top, width, height]: number[], parent: Element): HTMLElement {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const el = holder.firstElementChild as HTMLElement;
  parent.append(el);
  boxes.set(el, { left, top, right: left + width, bottom: top + height });
  return el;
}

/** A control's press as written: its box grown by `--uc-hit`, or its box alone when it takes no layer. */
function layer(el: HTMLElement): Rect {
  const box = boxes.get(el) as Rect;
  const hit = el.style.getPropertyValue("--uc-hit");
  if (!hit) return box;
  const [t, r, b, l] = hit.split(" ").map((v) => -Number.parseFloat(v));
  return { left: box.left - l, top: box.top - t, right: box.right + r, bottom: box.bottom + b };
}
const grow = (r: Rect, by: number): Rect => ({ left: r.left - by, top: r.top - by, right: r.right + by, bottom: r.bottom + by });
const overlap = (p: Rect, q: Rect) => p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;

/**
 * Every pair kept apart as Chrome hit-tests, on whole pixels: no two layers within a pixel of each other, no layer
 * within a pixel of another control's face. Returns the pairs that are not.
 */
function clashes(controls: HTMLElement[]): string[] {
  const out: string[] = [];
  for (const a of controls) {
    for (const b of controls) {
      if (a === b) continue;
      if (overlap(grow(layer(a), 0.5), grow(layer(b), 0.5)) && a.style.getPropertyValue("--uc-hit") && b.style.getPropertyValue("--uc-hit")) out.push(`${a.textContent} layer / ${b.textContent} layer`);
      if (overlap(grow(layer(a), 1), boxes.get(b) as Rect)) out.push(`${a.textContent} layer / ${b.textContent} face`);
    }
  }
  return out;
}

describe("fitHitAreas", () => {
  it("stops a link's press short of the button 2 px under it and of the picture over it (the products card at 390, R13)", () => {
    const root = document.createElement("div");
    const picture = control('<button class="uc-img-open">View picture</button>', [30, 159, 330, 186], root);
    const link = control('<a class="uc-link" href="https://example.com/a">Product page</a>', [262, 356, 98, 19], root);
    const button = control('<button class="uc-btn">Shortlist</button>', [279, 377, 81, 34], root);
    fitHitAreas(root);
    // Up to the picture with a pixel to spare (11 px of gap), and half the 2 px gap to the button, less half a pixel.
    expect(link.style.getPropertyValue("--uc-hit")).toBe("-10px 0px -0.5px 0px");
    // The button, cut to half a pixel over itself, takes the 4.5 px it lost under itself, where nothing is: its 44.
    expect(button.style.getPropertyValue("--uc-hit")).toBe("-0.5px 0px -9.5px 0px");
    // A picture is pressed as it is drawn, at 44 px or more: it takes no layer.
    expect(picture.style.getPropertyValue("--uc-hit")).toBe("");
    expect(clashes([picture, link, button])).toEqual([]);
  });

  it("shares a gap between two layers by its middle, gives a whole 44 px where nothing is near, and lets a neighbour that reaches less leave the rest", () => {
    const root = document.createElement("div");
    // A chip row 12 px over a disclosure, its button 11 px over the card's Later.
    const chip = control('<button class="uc-chip">09:00</button>', [34, 100, 60, 32], root);
    const disclosure = control('<button class="uc-disc-btn">What to bring</button>', [34, 144, 99, 27], root);
    const later = control('<button class="uc-btn">Later</button>', [34, 182, 61, 34], root);
    const alone = control('<button class="uc-btn" data-size="icon">Close</button>', [300, 400, 32, 32], root);
    fitHitAreas(root);
    // The chip wants 6 px down, the disclosure 8.5 up: 12 px, so each takes up to the middle less half a pixel; the
    // chip takes the half pixel it lost above itself, where nothing is.
    expect(chip.style.getPropertyValue("--uc-hit")).toBe("-6.5px 0px -5.5px 0px");
    // Disclosure to Later, 11 px: Later wants 5, so the disclosure may take the other 5, less a pixel; Later its 5.
    expect(disclosure.style.getPropertyValue("--uc-hit")).toBe("-5.5px 0px -5px 0px");
    expect(later.style.getPropertyValue("--uc-hit")).toBe("-5px 0px -5px 0px");
    expect(alone.style.getPropertyValue("--uc-hit")).toBe("-6px -6px -6px -6px");
    expect(clashes([chip, disclosure, later, alone])).toEqual([]);
  });

  it("keeps a layer off a field's face beside it, and leaves a control alone inside another (a link on a card that opens)", () => {
    const root = document.createElement("div");
    const field = control('<input aria-label="Name" />', [20, 20, 200, 40], root);
    const remove = control('<button class="uc-kv-remove">Remove</button>', [226, 28, 24, 24], root);
    const card = control('<div role="button">A card</div>', [20, 100, 300, 120], root);
    const inner = control('<a class="uc-link" href="https://example.com/b">Open</a>', [40, 180, 50, 19], card);
    fitHitAreas(root);
    // 6 px from the field: its layer stops a pixel short of the field's face, and takes the 5 px it lost on its right.
    expect(remove.style.getPropertyValue("--uc-hit")).toBe("-10px -15px -10px -5px");
    // Inside the card's own press, the link takes its whole 44 over the card.
    expect(inner.style.getPropertyValue("--uc-hit")).toBe("-12.5px 0px -12.5px 0px");
    expect(clashes([field, remove]).concat(clashes([inner, field, remove]))).toEqual([]);
  });

  it("grows a press cut on one side into the free space on the other, to 44 px (the flashcards' foot at 320, live phone check F8)", () => {
    const root = document.createElement("div");
    // After the last mark at 320 the go-again wraps under Start over: Start over's words 12 px tall, the go-again 11 px
    // under them, and nothing over them but the result's words.
    const restart = control('<button class="uc-btn">Start over</button>', [102, 315, 59, 12], root);
    const again = control('<button class="uc-btn">Go again on the 3 I missed</button>', [16, 338, 193, 36], root);
    fitHitAreas(root);
    // Under it, the gap's share (11 px, the go-again wanting 4 of it): 6. Over it, its 16 and the 10 the cut took.
    expect(restart.style.getPropertyValue("--uc-hit")).toBe("-26px 0px -6px 0px");
    expect(again.style.getPropertyValue("--uc-hit")).toBe("-4px 0px -4px 0px");
    const press = layer(restart);
    expect(press.bottom - press.top).toBe(44);
    expect(clashes([restart, again])).toEqual([]);
  });

  it("grows only as far as a pixel short of what lies that way, and not at all where both sides are cut", () => {
    const root = document.createElement("div");
    const above = control('<button class="uc-btn">Above</button>', [102, 274, 80, 34], root);
    const restart = control('<button class="uc-btn">Start over</button>', [102, 315, 59, 12], root);
    const again = control('<button class="uc-btn">Go again</button>', [16, 338, 193, 36], root);
    fitHitAreas(root);
    // The button over it is 7 px off: the gap is shared (3 px each, the button's 5 and Start over's 16 both reaching
    // past its middle), so there is nothing to grow into; under it, 6 as before. 21 px it stays, and nothing meets.
    expect(restart.style.getPropertyValue("--uc-hit")).toBe("-3px 0px -6px 0px");
    // The button over it, cut under itself, takes its loss above itself instead.
    expect(above.style.getPropertyValue("--uc-hit")).toBe("-7px 0px -3px 0px");
    // A picture (a face with no layer) 20 px over it: its 16 over itself, and 3 of the 10 the cut took, to a pixel short
    // of the picture.
    const root2 = document.createElement("div");
    const picture = control('<button class="uc-img-open">View picture</button>', [40, 115, 240, 180], root2);
    const restart2 = control('<button class="uc-btn">Start over</button>', [102, 315, 59, 12], root2);
    const again2 = control('<button class="uc-btn">Go again</button>', [16, 338, 193, 36], root2);
    fitHitAreas(root2);
    expect(restart2.style.getPropertyValue("--uc-hit")).toBe("-19px 0px -6px 0px");
    expect(clashes([above, restart, again]).concat(clashes([picture, restart2, again2]))).toEqual([]);
  });

  it("never lets two presses meet, over a hundred laid-out grids of controls of every size", () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const kinds = ['<button class="uc-btn">b</button>', '<a class="uc-link" href="https://example.com/">l</a>', '<button class="uc-chip">c</button>', '<button class="uc-checkbox">x</button>', '<button class="uc-img-open">p</button>', "<input />"];
    for (let round = 0; round < 100; round += 1) {
      const root = document.createElement("div");
      const controls: HTMLElement[] = [];
      let top = 0;
      for (let row = 0; row < 4; row += 1) {
        let left = 0;
        let tallest = 0;
        for (let col = 0; col < 3; col += 1) {
          const width = 14 + Math.floor(random() * 70);
          const height = 14 + Math.floor(random() * 40);
          const drop = random() * 3;
          controls.push(control(kinds[Math.floor(random() * kinds.length)], [left, top + drop, width, height], root));
          // Two pixels or more between faces: closer than that, two faces are within a pixel of each other on their own.
          left += width + 2 + random() * 16;
          tallest = Math.max(tallest, drop + height);
        }
        top += tallest + 2 + random() * 16;
      }
      fitHitAreas(root);
      expect(clashes(controls), `round ${round}`).toEqual([]);
      // Nothing is ever smaller than drawn, and nothing more than 44 px where it is under that.
      for (const el of controls) {
        const box = boxes.get(el) as Rect;
        const press = layer(el);
        expect(press.left <= box.left && press.top <= box.top && press.right >= box.right && press.bottom >= box.bottom).toBe(true);
        expect(press.bottom - press.top).toBeLessThanOrEqual(Math.max(44, box.bottom - box.top) + 0.01);
      }
    }
  });
});

describe("the surface fits its presses on a touch screen", () => {
  const spec: CardSpec = {
    components: [
      { id: "root", component: "Column", children: ["side"] },
      { id: "side", component: "Column", align: "end", children: ["link", "shortlist"] },
      { id: "link", component: "Link", label: "Product page", href: "https://example.com/lamp" },
      { id: "shortlist", component: "Button", child: "shortlist-label", action: { event: { name: "shortlist" } } },
      { id: "shortlist-label", component: "Text", text: "Shortlist" },
    ],
  } as unknown as CardSpec;
  const record: CardRecord = {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_hitareas0000000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A lamp",
    spec,
    data: {},
    finalActions: ["shortlist"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
    answeredEntryId: null,
  };
  class Observer {
    observe() {}
    disconnect() {}
  }
  const drawn = (pointer: "coarse" | "fine") => {
    vi.stubGlobal("ResizeObserver", Observer);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(pointer: ${pointer})`, media: query, addEventListener() {}, removeEventListener() {} }));
    const out = render(<UiSurface card={record} onAction={() => {}} readOnly={false} live />);
    const link = out.container.querySelector("a.uc-link") as HTMLElement;
    const button = out.container.querySelector("button.uc-btn") as HTMLElement;
    boxes.set(link, { left: 262, top: 356, right: 360, bottom: 375 });
    boxes.set(button, { left: 279, top: 377, right: 360, bottom: 411 });
    return { link, button };
  };

  it("writes each control's fitted press a frame after it is drawn, the link's stopping short of the button under it", async () => {
    const { link, button } = drawn("coarse");
    // Each takes above or below itself what the gap between them took: the link over itself, the button under itself.
    await waitFor(() => expect(link.style.getPropertyValue("--uc-hit")).toBe("-24.5px 0px -0.5px 0px"));
    expect(button.style.getPropertyValue("--uc-hit")).toBe("-0.5px 0px -9.5px 0px");
  });

  it("writes nothing under a mouse: the stylesheet gives no layer there", async () => {
    const { link } = drawn("fine");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(link.style.getPropertyValue("--uc-hit")).toBe("");
  });
});

describe("a deck's strip on a phone (DECISIONS 95, lane cards-phone-deck)", () => {
  class Observer {
    observe() {}
    disconnect() {}
  }
  function Strip() {
    const ref = useRef<HTMLDivElement>(null);
    useHitAreas(ref);
    return (
      <div ref={ref}>
        <div className="uc-strip">
          <button type="button" className="uc-btn">
            Choose
          </button>
        </div>
        <div className="uc-scroll">
          <a className="uc-link" href="https://example.com/page">
            Page
          </a>
        </div>
      </div>
    );
  }

  it("fits nothing while the strip scrolls sideways under a finger, and fits once it comes to rest", { timeout: 10000 }, async () => {
    vi.stubGlobal("ResizeObserver", Observer);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }));
    const { container } = render(<Strip />);
    const button = container.querySelector("button") as HTMLElement;
    boxes.set(button, { left: 40, top: 100, right: 120, bottom: 134 });
    await waitFor(() => expect(button.style.getPropertyValue("--uc-hit")).not.toBe(""));
    // The fit a moment after the first, once a move it set off has settled.
    await new Promise((resolve) => setTimeout(resolve, 750));
    let reads = 0;
    const measured = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      reads += 1;
      return measured.call(this);
    };
    // Every frame of a swipe scrolls the strip: no layer is fitted, so nothing reads the layout while it moves.
    const strip = container.querySelector(".uc-strip") as HTMLElement;
    for (let i = 0; i < 6; i += 1) strip.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(reads).toBe(0);
    // At rest it is fitted again; and a scroll anywhere else is fitted as before.
    strip.dispatchEvent(new Event("scrollend"));
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    reads = 0;
    (container.querySelector(".uc-scroll") as HTMLElement).dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(reads).toBeGreaterThan(0));
  });
});

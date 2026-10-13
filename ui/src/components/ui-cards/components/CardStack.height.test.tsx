/**
 * The closed deck is as tall as its tallest face in every frame (lane cards-fan-motion-2): a face that changes height
 * after the deck first measured it (a font coming in, a picture failing and leaving its row) is seen by an observer
 * and the deck takes the new height before that frame paints. Before, a favicon that failed after the first measure
 * left the deck 3 px too tall (247 against 244 px at 8 cards) until the fan was first opened. Not while the fan is
 * open: nothing reads the deck's layout in the fan's frames (DECISIONS 83).
 *
 * jsdom lays nothing out, so the browser's part is stood in for: a face's content is 224 px tall, 3 px more while its
 * row holds a favicon (the row's height with the icon's margin, as in Chrome), a face is padded as the stylesheet pads
 * it, and the observer reports a size change when the test says the browser would.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import Image from "./Image";
import { host as hostA } from "./test-host";
import { host } from "./test-host-b";

type Observed = { callback: ResizeObserverCallback; targets: Set<Element>; observer: ResizeObserver };
const observers = new Set<Observed>();

/** The browser's ResizeObserver as far as the deck uses it: what it watches, and a report when the test says so. */
class ResizeObserverFake {
  private readonly entry: Observed;
  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, targets: new Set(), observer: this as unknown as ResizeObserver };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.add(target);
  }
  unobserve(target: Element) {
    this.entry.targets.delete(target);
  }
  disconnect() {
    this.entry.targets.clear();
    observers.delete(this.entry);
  }
}

/** The browser's report after a layout that changed the watched boxes. */
function report() {
  for (const { callback, targets, observer } of [...observers]) {
    if (targets.size) callback([...targets].map((target) => ({ target }) as ResizeObserverEntry), observer);
  }
}
/** What the deck's observer watches (the fan's Fan or Grid switch watches its own track). */
const watched = () => [...observers].reduce((count, { targets }) => count + [...targets].filter((target) => target.closest(".uc-deck")).length, 0);

const FACE = 224;
const ICON_ROW = 3;
const original = {
  observer: globalThis.ResizeObserver,
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
};
const padding = document.createElement("style");

beforeAll(() => {
  globalThis.ResizeObserver = ResizeObserverFake as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.parentElement?.classList.contains("uc-rcard-face")) return 0;
      return FACE + (this.querySelector(".uc-figure") ? ICON_ROW : 0);
    },
  });
  padding.textContent = ".uc-rcard-face { padding: 8px 8px 12px; }";
  document.head.appendChild(padding);
});

afterAll(() => {
  globalThis.ResizeObserver = original.observer;
  if (original.offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", original.offsetHeight);
  padding.remove();
});

function deck(label: string) {
  const faces = ["Kestrel", "Arden", "Vela"].map((name) => (
    <div key={name} id={name}>
      {name === "Arden" ? <Image {...hostA()} url="https://www.example.com/favicon.ico" description="example.com" variant="icon" /> : null}
      {name}
    </div>
  ));
  return render(
    <CardStack {...host("stack")} label={label}>
      {faces}
    </CardStack>,
  );
}

const cardH = (container: HTMLElement) => (container.querySelector(".uc-stack") as HTMLElement).style.getPropertyValue("--uc-card-h");

describe("CardStack's deck height", () => {
  it("follows a face whose favicon fails after the first measure, before the frame paints", () => {
    const { container, unmount } = deck("3 sites");
    // First drawn: the tallest face is the one whose row holds the favicon.
    expect(cardH(container)).toBe(`${FACE + ICON_ROW + 20}px`);
    expect(watched()).toBe(3);

    fireEvent.error(container.querySelector(".uc-figure img") as HTMLImageElement);
    expect(container.querySelector(".uc-figure")).toBeNull();
    // The browser lays the face out shorter and reports it; the deck takes it in that same callback, as a browser would
    // run it (no test harness flushing React's work afterwards), so it is drawn the frame the face changed.
    const harness = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const actEnvironment = harness.IS_REACT_ACT_ENVIRONMENT;
    harness.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      report();
      expect(cardH(container)).toBe(`${FACE + 20}px`);
    } finally {
      harness.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
    unmount();
    expect(watched()).toBe(0);
  });

  it("watches nothing while the fan is open, and the faces again once it has closed", async () => {
    const { container, unmount } = deck("3 sites");
    expect(watched()).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "Open 3 sites, 3 cards" }));
    await screen.findByRole("dialog", { name: "3 sites" });
    expect(watched()).toBe(0);
    act(() => report());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(watched()).toBe(3);
    expect(cardH(container)).toBe(`${FACE + ICON_ROW + 20}px`);
    unmount();
  });
});

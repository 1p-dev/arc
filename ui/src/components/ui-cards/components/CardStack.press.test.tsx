/**
 * The fan is built on the press's pointer-down (DECISIONS 83, lane cards-fan-motion-2): every face of the fan is drawn
 * while the button is still held, hidden, so the click that follows only shows it; a press that does not end in that
 * click drops what it built; nothing built ahead can be seen, reached or pressed. Measured in a real Chrome by
 * ui/dev-cards/gallery-fan-motion.measure.mjs --starts.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

/** jsdom has no PointerEvent: a mouse event with the pointer's own fields, so React hands the handler a real press. */
class PointerEventStub extends MouseEvent {
  pointerId: number;
  isPrimary: boolean;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
    this.pointerType = init.pointerType ?? "mouse";
  }
}
const hadPointerEvent = "PointerEvent" in window;
beforeAll(() => {
  if (!hadPointerEvent) (window as unknown as { PointerEvent: typeof PointerEventStub }).PointerEvent = PointerEventStub;
});
afterAll(() => {
  if (!hadPointerEvent) delete (window as unknown as { PointerEvent?: unknown }).PointerEvent;
});

/** Each face counts its draws, so a test can tell when and where faces are built. */
let drawn = 0;
function Face({ id }: { id: string }) {
  drawn += 1;
  return <div>Site {id}</div>;
}
const faces = (count: number) => Array.from({ length: count }, (_, i) => <Face key={`r${i + 1}`} id={`r${i + 1}`} />);

const overlay = () => document.querySelector<HTMLElement>(".uc-overlay");

beforeEach(() => {
  drawn = 0;
});

describe("CardStack builds the fan on the press (DECISIONS 83)", () => {
  it("draws every face of the fan on the pointer-down, hidden, and the click that follows draws none", async () => {
    render(
      <CardStack {...host("stack")} label="12 sites">
        {faces(12)}
      </CardStack>,
    );
    expect(drawn).toBe(12);
    const deck = screen.getByRole("button", { name: "Open 12 sites, 12 cards" });

    fireEvent.pointerDown(deck, { button: 0 });
    // Built: the fan's twelve faces are drawn, laid out where the deck is, but hidden and out of reach.
    expect(drawn).toBe(24);
    expect(overlay()?.querySelectorAll(".uc-fan-card")).toHaveLength(12);
    expect(overlay()?.style.visibility).toBe("hidden");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryAllByRole("button", { name: /^Card / })).toEqual([]);
    expect(deck).toHaveAttribute("aria-expanded", "false");

    fireEvent.pointerUp(deck, { button: 0 });
    fireEvent.click(deck);
    // Shown: the same fan, nothing drawn again.
    const dialog = await screen.findByRole("dialog", { name: "12 sites" });
    expect(dialog).toBe(overlay());
    expect(dialog.style.visibility).toBe("");
    expect(drawn).toBe(24);
    expect(deck).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(overlay()).toBeNull(), { timeout: 4000 });
  });

  it("builds in the click when there was no pointer-down (Enter, Space), as before", async () => {
    render(
      <CardStack {...host("stack")} label="5 sites">
        {faces(5)}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 5 sites, 5 cards" });
    fireEvent.click(deck);
    await screen.findByRole("dialog", { name: "5 sites" });
    expect(drawn).toBe(10);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(overlay()).toBeNull(), { timeout: 4000 });
  });

  it("drops what it built when the press ends without the click: cancelled, released off the deck, or never clicked", async () => {
    render(
      <CardStack {...host("stack")} label="5 sites">
        {faces(5)}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 5 sites, 5 cards" });

    // A touch that became a scroll.
    fireEvent.pointerDown(deck, { button: 0 });
    expect(overlay()).not.toBeNull();
    fireEvent.pointerCancel(deck);
    expect(overlay()).toBeNull();

    // Released somewhere else: no click follows.
    fireEvent.pointerDown(deck, { button: 0 });
    expect(overlay()).not.toBeNull();
    fireEvent.pointerUp(document.body, { button: 0 });
    expect(overlay()).toBeNull();

    // Released on the deck, but the click never comes (a long press): dropped a moment later.
    fireEvent.pointerDown(deck, { button: 0 });
    fireEvent.pointerUp(deck, { button: 0 });
    expect(overlay()).not.toBeNull();
    await waitFor(() => expect(overlay()).toBeNull(), { timeout: 2500 });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("builds on the pointer-down wherever the deck is pressed: its open control over the top card, or a turned card past it", async () => {
    const { container } = render(
      <CardStack {...host("stack")} label="5 sites">
        {faces(5)}
      </CardStack>,
    );
    const deck = container.querySelector(".uc-deck") as HTMLElement;
    const open = screen.getByRole("button", { name: "Open 5 sites, 5 cards" });
    // The deepest card lies furthest under the top one; its turned edge reaches past the open control's box.
    const turned = deck.querySelector(":scope > .uc-rcard") as HTMLElement;
    const face = turned.querySelector(".uc-rcard-face") as HTMLElement;

    for (const [press, release] of [
      [turned, turned],
      [open, turned],
      [turned, open],
    ] as const) {
      fireEvent.pointerDown(press, { button: 0 });
      expect(overlay()?.querySelectorAll(".uc-fan-card")).toHaveLength(5);
      expect(overlay()?.style.visibility).toBe("hidden");
      // A release anywhere on the deck waits for its click; the click shows the fan built on the press.
      fireEvent.pointerUp(release, { button: 0 });
      expect(overlay()).not.toBeNull();
      const before = drawn;
      fireEvent.click(release);
      const dialog = await screen.findByRole("dialog", { name: "5 sites" });
      expect(dialog.style.visibility).toBe("");
      expect(drawn).toBe(before);
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(overlay()).toBeNull(), { timeout: 4000 });
    }
    // What a face holds takes no press of its own: it is inert, so the press is the card's under it.
    expect(face).toHaveAttribute("inert");
  });

  it("builds nothing for another button or a second finger", () => {
    render(
      <CardStack {...host("stack")} label="5 sites">
        {faces(5)}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 5 sites, 5 cards" });
    fireEvent.pointerDown(deck, { button: 2 });
    expect(overlay()).toBeNull();
    fireEvent.pointerDown(deck, { button: 0, isPrimary: false });
    expect(overlay()).toBeNull();
    expect(drawn).toBe(5);
  });
});

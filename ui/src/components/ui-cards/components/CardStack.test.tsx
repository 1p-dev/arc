import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CardSummaryContext } from "./card-summary";
import CardStack from "./CardStack";
import Image from "./Image";
import { host as hostA } from "./test-host";
import { host } from "./test-host-b";

function cards() {
  return [
    <div key="r1" id="r1">
      First site
    </div>,
    <div key="r2" id="r2">
      Second site
    </div>,
    <div key="r3" id="r3">
      Third site
    </div>,
  ];
}

const action = { event: { name: "pick", context: { from: "search" } } };

/** A card's open control: a card in the fan is a group named by its place, round a button named by its words (lane cards-a11y). */
const openOf = (card: Element) => card.querySelector(":scope > .uc-rcard-open") as HTMLElement;

describe("CardStack", () => {
  it("writes the card's summary under the stack, its first part strong, and counts the cards when there is none (recipes batch 2, J)", () => {
    const { container, unmount } = render(
      <CardSummaryContext.Provider value="5 results · Google search · 2 minutes ago">
        <CardStack {...host("deck")} label="5 car sites in Germany">
          {cards()}
        </CardStack>
      </CardSummaryContext.Provider>,
    );
    const caption = container.querySelector(".uc-deck-caption") as HTMLElement;
    expect(caption.querySelector("b")?.textContent).toBe("5 results");
    expect(caption.textContent).toBe("5 results · Google search · 2 minutes ago");
    unmount();
    const bare = render(<CardStack {...host("deck")}>{cards()}</CardStack>);
    expect(bare.container.querySelector(".uc-deck-caption")?.textContent).toBe("3 cards");
  });

  it("keeps a deck of any size inside a 390 phone at rest: the cards past the sixth lie under the last pose (DECISIONS 88)", () => {
    // The stage holds the turned and shifted cards around the 240 px top card; jsdom measures no face, so the tallest
    // (300 px) is assumed. A 390 phone's column is 358 px, less the chat's 16 px gutters.
    const stage = (n: number) => {
      const { container, unmount } = render(
        <CardStack {...host("deck")}>
          {Array.from({ length: n }, (_, i) => (
            <div key={`c${i}`} id={`c${i}`}>
              Card {i + 1}
            </div>
          ))}
        </CardStack>,
      );
      const padding = (container.querySelector(".uc-deck-stage") as HTMLElement).style.padding.split(" ").map((part) => Number.parseFloat(part));
      unmount();
      return 240 + padding[1] + padding[3];
    };
    const six = stage(6);
    expect(six).toBeLessThanOrEqual(358);
    for (const n of [8, 10, 20, 57]) expect(stage(n), String(n)).toBe(six);
    // A smaller deck is narrower: the poses are those it always drew.
    expect(stage(3)).toBeLessThan(six);
  });

  it("opens a dialog from the deck, closes on Escape and returns focus to the deck", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 3 car sites, 3 cards" });
    expect(deck).toHaveAttribute("aria-expanded", "false");
    deck.focus();
    fireEvent.click(deck);
    const dialog = await screen.findByRole("dialog", { name: "3 car sites" });
    expect(deck).toHaveAttribute("aria-expanded", "true");
    expect(document.documentElement.getAttribute("data-uc-lock")).toBe("true");
    const fanned = [...dialog.querySelectorAll('[role="group"][aria-label^="Card "]')];
    expect(fanned.map((card) => openOf(card).getAttribute("aria-label"))).toEqual(["First site", "Second site", "Third site"]);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(document.activeElement).toBe(deck);
    expect(document.documentElement.getAttribute("data-uc-lock")).toBeNull();
  });

  it("locks the scroll of the container it sits in, keeps that container's gutter, and restores its styles exactly", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflow = "auto";
    document.body.appendChild(scroller);
    // jsdom's CSS parser drops scrollbar-gutter, so the calls are watched; a browser keeps the property.
    const set = vi.spyOn(scroller.style, "setProperty");
    const removed = vi.spyOn(scroller.style, "removeProperty");
    // jsdom lays nothing out: the chat's stream, 600 px tall holding 2,000, with a 15 px scrollbar.
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 600 },
      offsetWidth: { configurable: true, get: () => 760 },
      clientWidth: { configurable: true, get: () => 745 },
    });
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
      { container: scroller.appendChild(document.createElement("div")) },
    );
    const before = scroller.getAttribute("style");
    const pageBefore = document.documentElement.getAttribute("style");
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    await screen.findByRole("dialog");
    expect(scroller.style.overflow).toBe("hidden");
    expect(set).toHaveBeenCalledWith("scrollbar-gutter", "stable");
    expect(scroller).toHaveAttribute("data-uc-scroll-lock", "true");
    // The page itself is left alone: it never scrolls in the chat, and a gutter on it is what shifted the screen.
    expect(document.documentElement.getAttribute("style")).toBe(pageBefore);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(scroller.getAttribute("style")).toBe(before);
    expect(removed).toHaveBeenCalledWith("scrollbar-gutter");
    expect(scroller).not.toHaveAttribute("data-uc-scroll-lock");
    scroller.remove();
  });

  it("leaves a gutter the container already keeps stable on both edges as it is (the chat's stream on mai)", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflow = "auto";
    document.body.appendChild(scroller);
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 600 },
      offsetWidth: { configurable: true, get: () => 1019 },
      clientWidth: { configurable: true, get: () => 989 },
    });
    // jsdom computes no scrollbar-gutter: the stream's stylesheet value is given here.
    const computed = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = computed(el, pseudo);
      if (el !== scroller) return style;
      return new Proxy(style, {
        get: (target, key) => {
          if (key === "getPropertyValue") return (name: string) => (name === "scrollbar-gutter" ? "stable both-edges" : target.getPropertyValue(name));
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    const set = vi.spyOn(scroller.style, "setProperty");
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
      { container: scroller.appendChild(document.createElement("div")) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    await screen.findByRole("dialog");
    expect(scroller.style.overflow).toBe("hidden");
    expect(set).not.toHaveBeenCalledWith("scrollbar-gutter", expect.anything());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    spy.mockRestore();
    scroller.remove();
  });

  it("keeps no gutter where the container's scrollbar takes no room (an overlay scrollbar)", async () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "scroll";
    document.body.appendChild(scroller);
    const set = vi.spyOn(scroller.style, "setProperty");
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 600 },
      offsetWidth: { configurable: true, get: () => 760 },
      clientWidth: { configurable: true, get: () => 760 },
    });
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
      { container: scroller.appendChild(document.createElement("div")) },
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    await screen.findByRole("dialog");
    expect(scroller.style.overflow).toBe("hidden");
    expect(set).not.toHaveBeenCalledWith("scrollbar-gutter", "stable");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(scroller.style.overflow).toBe("");
    expect(scroller.style.overflowY).toBe("scroll");
    scroller.remove();
  });

  it("Escape drops a focused card before it closes; blank space closes", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    const dialog = await screen.findByRole("dialog");
    const card = screen.getByRole("group", { name: "Card 2 of 3" });
    fireEvent.click(openOf(card));
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Choose" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(openOf(card)).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "Choose" })).toBeNull();
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(dialog.querySelector(".uc-fan-stage") as HTMLElement);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  });

  it("covers the fan with the opened card at every width: the other cards leave the screen and the tab order until it is put back", async () => {
    // The live check on mai (planning/ui-cards/lanes/live-check-2.md, item 8): at 390 the fanned cards showed beneath
    // the opened one. The opened card is the reading surface (DECISIONS 54); the fan behind it is hidden, at any width
    // the fan is drawn (under 700 px the deck opens as a strip, DECISIONS 95: CardStack.strip.test.tsx).
    const was = window.innerWidth;
    for (const width of [700, 1280]) {
      window.innerWidth = width;
      const view = render(
        <CardStack {...host("stack")} label="3 car sites">
          {cards()}
        </CardStack>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
      const dialog = await screen.findByRole("dialog", { name: "3 car sites" });
      const card = screen.getByRole("group", { name: "Card 2 of 3" });
      fireEvent.click(card);
      expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
      expect(screen.getAllByRole("group", { name: /^Card \d of 3$/ })).toEqual([card]);
      const others = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")].filter((other) => other !== card);
      expect(others).toHaveLength(2);
      for (const other of others) {
        expect(other).toHaveAttribute("aria-hidden", "true");
        expect(openOf(other)).toHaveAttribute("tabindex", "-1");
        // A tap where a hidden card lies reaches the stage behind it, which puts the opened card back.
        expect(other.style.pointerEvents).toBe("none");
      }
      fireEvent.keyDown(window, { key: "Escape" });
      expect(openOf(card)).toHaveAttribute("aria-pressed", "false");
      expect(screen.getAllByRole("group", { name: /^Card \d of 3$/ })).toHaveLength(3);
      for (const other of others) {
        expect(other).not.toHaveAttribute("aria-hidden");
        expect(openOf(other)).toHaveAttribute("tabindex", "0");
      }
      view.unmount();
    }
    window.innerWidth = was;
  });

  it("Choose emits the action with the chosen id, closes, and puts the chosen card on top of the deck", async () => {
    const h = host("stack");
    const { container } = render(
      <CardStack {...h} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    const deck = screen.getByRole("button", { name: "Open 3 car sites, 3 cards" });
    fireEvent.click(deck);
    await screen.findByRole("dialog");
    // Let the fan land before choosing, so the return journey runs.
    await new Promise((r) => setTimeout(r, 120));
    fireEvent.click(screen.getByRole("group", { name: "Card 2 of 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "pick", context: { from: "search", value: "r2" } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    // The deck's last card is its top card (its open control comes first, laid over it).
    const top = deck.closest(".uc-deck")?.lastElementChild as HTMLElement;
    expect(top.textContent).toContain("Second site");
    expect(top.textContent).toContain("Chosen");
    expect(container.textContent).toContain("Chosen: card 2 of 3");
  });

  it("offers no Choose when the stack is answered or read-only, but still opens for a look", async () => {
    render(
      <CardStack {...host("stack", { readOnly: true })} label="3 car sites" choose action={action} value="r1">
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("group", { name: "Card 1 of 3" }));
    expect(screen.queryByRole("button", { name: "Choose" })).toBeNull();
  });

  it("traps Tab inside the overlay", async () => {
    render(
      <CardStack {...host("stack")} label="3 car sites" choose action={action}>
        {cards()}
      </CardStack>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open 3 car sites, 3 cards" }));
    const dialog = await screen.findByRole("dialog");
    const nodes = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]'));
    nodes[nodes.length - 1].focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(nodes[0]);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(nodes[nodes.length - 1]);
  });

  it("opens a fanned card as the reading surface: the chat column's width, its pictures viewable, the faces previews (DECISIONS 54)", async () => {
    const column = document.createElement("div");
    column.className = "ui-card uc-mount";
    document.body.appendChild(column);
    column.getBoundingClientRect = () => ({ left: 0, top: 0, right: 680, bottom: 0, width: 680, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const faces = ["Kestrel", "Arden", "Vela"].map((name) => (
      <div key={name} id={name}>
        <Image {...hostA()} url={`https://images.example.com/${name}.png`} description={name} variant="mediumFeature" />
        {name}
      </div>
    ));
    render(
      <CardStack {...host("stack")} label="3 cars">
        {faces}
      </CardStack>,
      { container: column },
    );
    // On the deck a picture is part of the card: the deck is the one button.
    expect(column.querySelectorAll("button.uc-img-open")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Open 3 cars, 3 cards" }));
    const dialog = await screen.findByRole("dialog", { name: "3 cars" });
    expect(dialog.querySelectorAll("button.uc-img-open")).toHaveLength(0);
    const card = screen.getByRole("group", { name: "Card 2 of 3" });
    fireEvent.click(card);
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    // Opened: as wide as the column the deck sits in, and its picture opens full screen.
    expect(card.style.width).toBe("680px");
    expect(card.querySelectorAll("button.uc-img-open")).toHaveLength(1);
    expect(dialog.querySelectorAll("button.uc-img-open")).toHaveLength(1);
    fireEvent.click(card.querySelector("button.uc-img-open") as Element);
    expect(await screen.findByRole("dialog", { name: "Arden" })).toBeInTheDocument();
    // The picture's own click never closes or refocuses the fan around it.
    expect(openOf(card)).toHaveAttribute("aria-pressed", "true");
    column.remove();
  });
});

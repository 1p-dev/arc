import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Button from "./Button";
import Card, { Listing } from "./Card";
import Image, { PicturesOpen } from "./Image";
import Link from "./Link";
import { host } from "./test-host";

/**
 * DECISIONS 74: a card about one thing with a page opens it as a whole, on a click or on Enter, while a picture inside
 * opens the viewer and a Link or a Button inside keeps its own press.
 */

const APPLE = "https://www.apple.com/uk/mac-studio/";

/** A product card's body: a picture, a heading, a line of text and the closing link. */
function Body({ link = APPLE, onAsk, openLink }: { link?: string; onAsk?: () => void; openLink?: (href: string) => void }) {
  return (
    <div className="uc-column">
      <Image {...host({ id: "picture" })} url="https://www.apple.com/mac-studio.jpg" description="Mac Studio" />
      <h2 className="uc-text" data-variant="h2">
        Mac Studio, M5 Ultra
      </h2>
      <p className="uc-text" data-variant="body">
        Apple's most powerful chip in a box under 20 cm square.
      </p>
      {onAsk ? <Button {...host({ id: "ask", onAction: onAsk })} label="Ask about it" action={{ event: { name: "ask" } }} /> : null}
      <Link {...host({ id: "see", openLink })} href={link} label="See it at Apple" />
    </div>
  );
}

const cardLink = (container: HTMLElement) => container.querySelector<HTMLAnchorElement>("a.uc-card-link");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Card with a page (DECISIONS 74)", () => {
  it("draws no link and no pointer for a card without one", () => {
    const { container } = render(<Card {...host()} child={<Body />} />);
    expect(cardLink(container)).toBeNull();
    expect(container.querySelector('[data-view="Card"] > a')).toBeNull();
  });

  it("is a link the keyboard reaches first, named by the card's heading, opening an https page in a new tab with noopener", () => {
    const { container } = render(<Card {...host()} href={APPLE} child={<Body />} />);
    const link = screen.getByRole("link", { name: "Mac Studio, M5 Ultra" });
    expect(link).toBe(cardLink(container));
    expect(link).toHaveAttribute("href", APPLE);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    const card = container.querySelector('[data-view="Card"]') as HTMLElement;
    // First in the card, so Tab lands on the card before the picture and the inner link.
    expect(card.firstElementChild).toBe(link);
    expect(screen.getByRole("link", { name: /See it at Apple/ })).not.toBe(link);
  });

  it("opens a page in Player One in the same tab", () => {
    const { container } = render(<Card {...host()} href="/chat/agent/main/aa/0ec54be2" child={<Body />} />);
    const link = cardLink(container) as HTMLAnchorElement;
    expect(link).toHaveAttribute("href", "/chat/agent/main/aa/0ec54be2");
    expect(link).not.toHaveAttribute("target");
    expect(link).not.toHaveAttribute("rel");
  });

  it("takes its name from the accessibility label when it has one, and follows its heading when the words change", async () => {
    const { container, rerender } = render(<Card {...host()} href={APPLE} accessibility={{ label: "Mac Studio at Apple" }} child={<Body />} />);
    expect(cardLink(container)).toHaveAttribute("aria-label", "Mac Studio at Apple");
    let rename = (_name: string) => {};
    function Renamed() {
      const [name, setName] = useState("Mac Studio, M5 Ultra");
      rename = setName;
      return (
        <h2 className="uc-text" data-variant="h2">
          {name}
        </h2>
      );
    }
    rerender(<Card {...host()} href={APPLE} child={<Renamed />} />);
    expect(cardLink(container)).toHaveAttribute("aria-label", "Mac Studio, M5 Ultra");
    // The heading's own words change (a bound value under ui_update) without the card drawing again: the name is read
    // again when the keyboard reaches the card.
    act(() => rename("Mac Studio, M5 Max"));
    act(() => (cardLink(container) as HTMLAnchorElement).focus());
    await waitFor(() => expect(cardLink(container)).toHaveAttribute("aria-label", "Mac Studio, M5 Max"));
  });

  it("opens its page on a click on its words or its surface, through the link", () => {
    const openLink = vi.fn();
    const around = vi.fn();
    const { container } = render(
      <div onClick={around}>
        <Card {...host()} href={APPLE} openLink={openLink} child={<Body />} />
      </div>,
    );
    let handed = 0;
    (cardLink(container) as HTMLAnchorElement).addEventListener("click", () => handed++);
    fireEvent.click(screen.getByText(/most powerful chip/));
    fireEvent.click(container.querySelector('[data-view="Card"]') as HTMLElement);
    expect(handed).toBe(2);
    expect(openLink.mock.calls).toEqual([[APPLE], [APPLE]]);
    // The card's press is its own: nothing around it hears the click as well.
    expect(around).not.toHaveBeenCalled();
  });

  it("lets the link open the page itself when the host gives no opener", () => {
    const { container } = render(<Card {...host()} href={APPLE} child={<Body />} />);
    const link = cardLink(container) as HTMLAnchorElement;
    let followed: MouseEvent | null = null;
    link.addEventListener("click", (event) => {
      followed = event;
      event.preventDefault(); // jsdom does not navigate; the browser follows the link here
    });
    fireEvent.click(screen.getByText(/most powerful chip/));
    expect(followed).not.toBeNull();
    expect((followed as unknown as MouseEvent).target).toBe(link);
  });

  it("opens on Enter: the link is a real anchor, and nothing around the card hears its click", () => {
    const openLink = vi.fn();
    const aroundClick = vi.fn();
    const { container } = render(
      // A fanned card (CardStack) takes a click for itself; inside the opened card the card's own press may not reach it.
      <div role="button" tabIndex={0} onClick={aroundClick}>
        <Card {...host()} href={APPLE} openLink={openLink} child={<Body />} />
      </div>,
    );
    const link = cardLink(container) as HTMLAnchorElement;
    link.focus();
    expect(document.activeElement).toBe(link);
    expect(link.tagName).toBe("A");
    // The click the browser makes of Enter on a link.
    fireEvent.click(link);
    expect(openLink).toHaveBeenCalledWith(APPLE);
    expect(aroundClick).not.toHaveBeenCalled();
  });

  it("opens the viewer, not the page, on a click on its picture", () => {
    const openLink = vi.fn();
    const { container } = render(<Card {...host()} href={APPLE} openLink={openLink} child={<Body />} />);
    fireEvent.click(screen.getByRole("button", { name: "View picture: Mac Studio" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // A click inside the viewer, a portal, does not reach the card either.
    fireEvent.click(screen.getByRole("dialog"));
    expect(openLink).not.toHaveBeenCalled();
    expect(cardLink(container)).not.toBeNull();
  });

  it("lets an inner Link open its own address and an inner Button send its own action", () => {
    const openLink = vi.fn();
    const onAction = vi.fn();
    render(<Card {...host()} href={APPLE} openLink={openLink} child={<Body link="https://www.apple.com/uk/shop/buy-mac/mac-studio" onAsk={onAction} openLink={openLink} />} />);
    fireEvent.click(screen.getByRole("link", { name: /See it at Apple/ }));
    expect(openLink.mock.calls).toEqual([["https://www.apple.com/uk/shop/buy-mac/mac-studio"]]);
    fireEvent.click(screen.getByRole("button", { name: "Ask about it" }));
    expect(onAction).toHaveBeenCalledWith({ name: "ask" });
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it("opens nothing when the click ends a selection of its words", () => {
    const openLink = vi.fn();
    render(<Card {...host()} href={APPLE} openLink={openLink} child={<Body />} />);
    const words = screen.getByText(/most powerful chip/);
    const range = document.createRange();
    range.selectNodeContents(words);
    const selection = window.getSelection() as Selection;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.click(words);
    expect(openLink).not.toHaveBeenCalled();
    selection.removeAllRanges();
    fireEvent.click(words);
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it("ignores a press in a portal that React bubbles through the card", () => {
    const openLink = vi.fn();
    function Floating() {
      return createPortal(<p>A menu floating over the page</p>, document.body);
    }
    render(<Card {...host()} href={APPLE} openLink={openLink} child={<Floating />} />);
    fireEvent.click(screen.getByText("A menu floating over the page"));
    expect(openLink).not.toHaveBeenCalled();
  });

  it.each(["javascript:alert(1)", "http://hotel.example/", "//evil.example", "/\\evil.example", "data:text/html,hi", "   "])("draws no link for the bound address %j", (href) => {
    const { container } = render(<Card {...host()} href={href} child={<Body />} />);
    expect(cardLink(container)).toBeNull();
    expect(container.querySelector('[data-view="Card"] > a')).toBeNull();
  });

  it("ignores its page where a control around it owns the press: a choice's row, a closed deck, a fanned card", () => {
    for (const value of ["pointer", "off"] as const) {
      const openLink = vi.fn();
      const { container, unmount } = render(
        <PicturesOpen value={value}>
          <Card {...host()} href={APPLE} openLink={openLink} child={<Body />} />
        </PicturesOpen>,
      );
      expect(cardLink(container), value).toBeNull();
      fireEvent.click(screen.getByText(/most powerful chip/));
      expect(openLink).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("leaves a press on a sound's scrubber to the scrubber (the canon keeps every other input out of a card with a page)", () => {
    const openLink = vi.fn();
    render(<Card {...host()} href={APPLE} openLink={openLink} child={<input type="range" aria-label="Seek" />} />);
    fireEvent.click(screen.getByRole("slider", { name: "Seek" }));
    expect(openLink).not.toHaveBeenCalled();
  });

  it("is a deck's face with no box of its own, its link the opened card's", () => {
    const { container } = render(
      <Listing as="face">
        <Card {...host()} href={APPLE} child={<Body />} />
      </Listing>,
    );
    const face = container.querySelector('[data-view="Card"]') as HTMLElement;
    expect(face).toHaveClass("uc-card-face");
    expect(face).not.toHaveClass("uc-card");
    expect(face).toHaveAttribute("data-tier", "face");
    expect(cardLink(container)).toHaveAttribute("href", APPLE);
  });
});

describe("Card with a page through the real surface", () => {
  const spec = {
    root: "root",
    components: [
      { id: "root", component: "Grid", columns: 2, children: { componentId: "product", path: "/products" } },
      { id: "product", component: "Card", child: "body", href: { path: "href" } },
      { id: "body", component: "Column", children: ["picture", "name", "line", "link"] },
      { id: "picture", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "largeFeature", fit: "cover" },
      { id: "name", component: "Text", text: { path: "name" }, variant: "h2" },
      { id: "line", component: "Text", text: { path: "line" } },
      { id: "link", component: "Link", href: { path: "shop" }, label: "See it", icon: "external-link" },
    ],
  } as CardSpec;
  const record: CardRecord = {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_clickable00000000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Desktops",
    spec,
    data: {
      products: [
        { name: "Mac Studio", image: "https://www.apple.com/mac-studio.jpg", line: "The smallest.", href: APPLE, shop: "https://www.apple.com/uk/shop/buy-mac/mac-studio" },
        { name: "Legion Tower 7i", image: "https://www.lenovo.com/legion.jpg", line: "The gaming one.", href: "https://www.lenovo.com/gb/en/legion-7i", shop: "https://www.lenovo.com/gb/en/legion-7i" },
        { name: "No page", line: "Nothing to open.", href: "javascript:alert(1)" },
      ],
    },
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: null,
  };

  it("binds each item's page, names each by its heading, and opens the item's own page, picture and link aside", async () => {
    const openLink = vi.fn();
    const { container } = render(<UiSurface card={record} onAction={() => {}} openLink={openLink} live />);
    await screen.findByText("Legion Tower 7i");
    const links = [...container.querySelectorAll<HTMLAnchorElement>("a.uc-card-link")];
    expect(links.map((link) => [link.getAttribute("aria-label"), link.getAttribute("href")])).toEqual([
      ["Mac Studio", APPLE],
      ["Legion Tower 7i", "https://www.lenovo.com/gb/en/legion-7i"],
    ]);
    // The third item's bound address is refused: a plain card.
    expect(container.querySelectorAll('[data-view="Card"]:has(> a.uc-card-link)')).toHaveLength(2);

    fireEvent.click(screen.getByText("The gaming one."));
    expect(openLink.mock.calls).toEqual([["https://www.lenovo.com/gb/en/legion-7i"]]);
    fireEvent.click(screen.getByText("Nothing to open."));
    expect(openLink).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "View picture: Mac Studio" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(openLink).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getAllByRole("link", { name: /See it/ })[0]);
    expect(openLink.mock.calls.at(-1)).toEqual(["https://www.apple.com/uk/shop/buy-mac/mac-studio"]);
    expect(openLink).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});

describe("a deck's face with a page (a composed deck, as the retired fanned-cards recipe drew it)", () => {
  const items = [
    { title: "mobile.de", description: "Germany's largest car marketplace.", href: "https://www.mobile.de/" },
    { title: "AutoScout24", description: "Europe-wide listings.", href: "https://www.autoscout24.com/" },
    { title: "TheParking.eu", description: "One search, many sites.", href: "https://www.theparking.eu/" },
  ];
  const record: CardRecord = {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_clickable00000000002",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Car sites",
    spec: {
      root: "root",
      components: [
        { id: "root", component: "CardStack", children: { componentId: "item", path: "/items" }, label: "3 car sites" },
        { id: "item", component: "Card", child: "item-body", href: { path: "href" } },
        { id: "item-body", component: "Column", children: ["item-title", "item-description"] },
        { id: "item-title", component: "Text", text: { path: "title" }, variant: "h4" },
        { id: "item-description", component: "Text", text: { path: "description" }, variant: "body" },
      ],
    } as CardSpec,
    data: { items },
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: null,
  };

  it("leaves the closed deck and the fanned cards to the deck, and opens the page from the opened card, which stays open", async () => {
    const openLink = vi.fn();
    const { container } = render(<UiSurface card={record} onAction={() => {}} openLink={openLink} live />);
    await screen.findAllByText("AutoScout24");
    // The closed deck is one button: its faces carry no link, and a click on one opens the fan.
    expect(container.querySelectorAll("a.uc-card-link")).toHaveLength(0);
    expect(container.querySelectorAll(".uc-deck .uc-card-face")).toHaveLength(items.length);
    fireEvent.click(screen.getByRole("button", { name: /^Open / }));
    await screen.findByRole("dialog");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(document.querySelectorAll(".uc-overlay a.uc-card-link")).toHaveLength(0);
    // A card in the fan is a group named by its place, round its open control (lane cards-a11y).
    const second = screen.getByRole("group", { name: `Card 2 of ${items.length}` });
    const opener = second.querySelector(":scope > .uc-rcard-open") as HTMLElement;
    fireEvent.click(second);
    expect(opener).toHaveAttribute("aria-pressed", "true");
    expect(openLink).not.toHaveBeenCalled();
    // Opened, the card is the reading surface (ruling 54): its own page is a link the keyboard reaches.
    const link = second.querySelector("a.uc-card-link") as HTMLAnchorElement;
    expect(link).toHaveAttribute("href", "https://www.autoscout24.com/");
    expect(link).toHaveAttribute("aria-label", "AutoScout24");
    expect(document.querySelectorAll(".uc-overlay a.uc-card-link")).toHaveLength(1);
    fireEvent.click(within(second).getByText("Europe-wide listings."));
    expect(openLink.mock.calls).toEqual([["https://www.autoscout24.com/"]]);
    // The press was the card's page, not the fan's: the card is still open.
    expect(opener).toHaveAttribute("aria-pressed", "true");
    // Enter on the card's link is the link's (the browser then follows it): the fan neither cancels it nor closes the card.
    expect(fireEvent.keyDown(link, { key: "Enter" })).toBe(true);
    expect(opener).toHaveAttribute("aria-pressed", "true");
    // Enter on the opened card's own control (a native button, whose Enter is its click) still closes it.
    fireEvent.click(opener);
    expect(opener).toHaveAttribute("aria-pressed", "false");
  });
});

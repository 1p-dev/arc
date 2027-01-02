/** @vitest-environment jsdom */
// A deck that picks, as an agent composes one (CardStack with `choose`, a face per item; the shape the items card drew
// before recipes, whose fixture went with the fanned-cards recipe, DECISIONS 84), through the real engine and registry:
// the stage hugs the turned cards, a face carries the item's details, and a pick from the fan answers with the item's
// own value, never the card's list position.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "./UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";

const car = (index: number, title: string, meta: string) => ({ value: `car-${index}`, title, meta, image: `https://images.example.com/cars/${index}.jpg`, alt: title });
const deck: { spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; wait: boolean } = {
  spec: {
    components: [
      { id: "root", component: "Column", children: ["deck"] },
      { id: "deck-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
      { id: "deck-title", component: "Text", text: { path: "title" }, variant: "h4" },
      { id: "deck-meta", component: "Text", text: { path: "meta" }, variant: "caption", maxLines: 2 },
      { id: "deck-card", component: "Column", children: ["deck-image", "deck-title", "deck-meta"] },
      { id: "deck", component: "CardStack", children: { componentId: "deck-card", path: "/items" }, choose: true, value: { path: "/selection" }, action: { event: { name: "choose" } } },
    ],
  } as CardSpec,
  data: { items: [car(0, "mobile.de", "Germany's largest"), car(1, "AutoScout24", "Across Europe"), car(2, "Autohaus24", "Dealer prices"), car(3, "TheParking", "Meta-search")] },
  finalActions: ["choose"],
  wait: true,
};

function record(data: Record<string, unknown> = deck.data): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_deck",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A deck",
    spec: deck.spec,
    data: structuredClone(data),
    finalActions: deck.finalActions,
    wait: deck.wait,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const items = deck.data.items as Array<{ value: string; title: string; meta?: string }>;

describe("the items deck", () => {
  // A pick is kept until its card is answered, and every test here draws the same open card.
  beforeEach(() => sessionStorage.clear());

  it("hugs its cards: the stage is padded by exactly what the turned cards reach, and the caption counts them", () => {
    const { container } = render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    const stage = container.querySelector(".uc-deck-stage") as HTMLElement;
    expect(stage.style.padding).toMatch(/^\d+px \d+px \d+px \d+px$/);
    expect(stage.style.height).toBe("");
    const [top, right, bottom, left] = stage.style.padding.split(" ").map((v) => Number.parseInt(v, 10));
    // A few dozen pixels for the turned cards, never the old fixed stage around a floating deck.
    for (const side of [top, right, bottom, left]) expect(side).toBeLessThan(80);
    expect(container.querySelector(".uc-deck-caption")?.textContent).toBe(`${items.length} cards`);
  });

  it("puts each item's details on its face, under the picture", () => {
    const { container } = render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    const faces = [...container.querySelectorAll(".uc-deck .uc-rcard-face")];
    expect(faces).toHaveLength(items.length);
    for (const item of items) {
      const face = faces.find((f) => f.textContent?.includes(item.title));
      expect(face, item.title).toBeDefined();
      if (item.meta) expect(face?.textContent).toContain(item.meta);
      expect(face?.querySelector(".uc-figure")).not.toBeNull();
    }
    expect(container.querySelector('.uc-rcard-face .uc-text[data-clamp="true"]')).not.toBeNull();
  });

  it("answers a pick from the fan with the item's value", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: /^Open / }));
    await screen.findByRole("dialog");
    await new Promise((resolve) => setTimeout(resolve, 120));
    fireEvent.click(screen.getByRole("group", { name: `Card 2 of ${items.length}` }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Choose" }));
    });
    await waitFor(() => expect(onAction).toHaveBeenCalled());
    const press = onAction.mock.calls[0]?.[0] as { name: string; context?: Record<string, unknown>; values: Record<string, unknown> };
    expect(press.name).toBe("choose");
    expect(press.values).toEqual({ selection: items[1]?.value });
    expect(press.context?.value).toBe(items[1]?.value);
  });

  it("shows a chosen value as its card on top, the item's value read back to its card", () => {
    const { container } = render(<UiSurface card={record({ ...deck.data, selection: items[0]?.value })} onAction={vi.fn()} readOnly={false} />);
    expect(container.querySelector(".uc-deck-caption")?.textContent).toBe(`Chosen: card 1 of ${items.length}`);
    const top = container.querySelector(".uc-deck")?.lastElementChild as HTMLElement;
    expect(top.textContent).toContain(items[0]?.title);
  });
});

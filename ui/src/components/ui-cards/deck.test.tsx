/** @vitest-environment jsdom */
// The deck as the items card drew it before recipes (runtime/src/ui-cards/recipes/fixtures/fanned-cards.cars.json),
// through the real engine and registry: the stage hugs the turned cards, a face carries the item's
// details, and a pick from the fan answers with the item's own value, never the card's list position.
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "./UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";

const FIXTURES = path.resolve(__dirname, "../../../../runtime/src/ui-cards/recipes/fixtures");
type Expected = { spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; wait: boolean };
const deck = (JSON.parse(fs.readFileSync(path.join(FIXTURES, "fanned-cards.cars.json"), "utf8")) as { expected: Expected }).expected;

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
    fireEvent.click(screen.getByRole("button", { name: `Card 2 of ${items.length}` }));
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

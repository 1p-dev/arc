/**
 * The fold after the answer under reduced motion (DECISIONS 69): the detail closes at once, in the frame the answer
 * arrives, and the thread is held the same way: the detail's top stays where it was and the shrunk range is made up
 * under the last message. A file of its own because Motion reads the reduced-motion preference once per module.
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerScrollerHold } from "@/lib/keep-in-place";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/rows-that-open.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: Record<string, unknown>;
  finalActions: string[];
};

const DETAIL_PX = 70;
const DETAIL_Y = 1400;
const BELOW = 220;
const VIEW = 600;

function placesCard(state: CardRecord["state"], revision: number): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_settle69places000002",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    spec: { components: recipe.components },
    data: { ...recipe.data, selection: "ember" },
    finalActions: recipe.finalActions,
    wait: true,
    round: 1,
    revision,
    state,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: state === "answered" ? "entry-1" : null,
  };
}

const heightOf = (box: HTMLElement) => (box.style.height === "auto" || box.style.height === "" ? DETAIL_PX : parseFloat(box.style.height));

beforeAll(() => {
  const plain = window.matchMedia;
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
});
let offsetHeight: PropertyDescriptor | undefined;
beforeEach(() => {
  offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("uc-detail-inner")) return DETAIL_PX;
      if (this.classList.contains("uc-detail")) return heightOf(this);
      return 0;
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
});

describe("the fold after the answer under reduced motion (DECISIONS 69)", () => {
  it("closes at once in the answer's frame, keeps the detail's top where it was, and reopens at once", async () => {
    const view = (c: CardRecord, a?: string) => (
      <div data-testid="scroller" style={{ overflowY: "auto" }}>
        <UiSurface card={c} onAction={() => {}} readOnly={false} answered={a} live />
      </div>
    );
    const { rerender } = render(view(placesCard("open", 1)));
    await screen.findByText("Little Saffron");
    const detail = screen.getAllByRole("radio")[0].closest(".uc-choice")?.querySelector(".uc-detail") as HTMLElement;
    expect(detail.style.height).toBe("auto");

    const scroller = screen.getByTestId("scroller");
    let stored = 0;
    let spacer = 0;
    const max = () => Math.max(0, DETAIL_Y + heightOf(detail) + BELOW + spacer - VIEW);
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => VIEW });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => max() + VIEW });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => Math.min(stored, max()),
      set: (value: number) => {
        stored = Math.max(0, Math.min(value, max()));
      },
    });
    vi.spyOn(detail, "getBoundingClientRect").mockImplementation(() => {
      const top = DETAIL_Y - scroller.scrollTop;
      return { top, bottom: top + heightOf(detail), left: 0, right: 720, width: 720, height: heightOf(detail), x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    scroller.scrollTop = max();
    const skipFollow = vi.fn();
    const off = registerScrollerHold(scroller, { skipFollow, extendBottom: (px) => (spacer += px) });
    const before = detail.getBoundingClientRect().top;

    rerender(view(placesCard("answered", 1), "choose"));
    // No frames: shut at once, closed for the accessibility tree, and nothing above it moved.
    expect(detail.style.height).toBe("0px");
    expect(detail).toHaveAttribute("data-collapsed", "true");
    expect(detail).toHaveAttribute("aria-hidden", "true");
    expect(detail.getBoundingClientRect().top).toBe(before);
    expect(spacer).toBe(DETAIL_PX);
    expect(skipFollow).toHaveBeenCalled();

    rerender(view(placesCard("open", 2)));
    expect(detail.style.height).toBe("auto");
    expect(detail).not.toHaveAttribute("aria-hidden");
    off();
  });
});

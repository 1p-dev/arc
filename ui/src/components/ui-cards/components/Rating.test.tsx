import { render, screen } from "@testing-library/react";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import Rating from "./Rating";
import { host } from "./test-host";

const parts = (container: HTMLElement) =>
  [...(container.querySelector('[data-view="Rating"]')?.children ?? [])].map((part) => [part.getAttribute("class"), part.textContent]);

describe("Rating", () => {
  it("draws one filled star, the value to one decimal, the word and the count in brackets, in that order", () => {
    const { container } = render(<Rating {...host()} value={4.6} count={1204} label="Excellent" />);
    expect(parts(container)).toEqual([
      ["lucide lucide-star uc-icon uc-rating-star", ""],
      ["uc-rating-value uc-tnum", "4.6/5"],
      ["uc-rating-label", "Excellent"],
      ["uc-rating-count uc-tnum", "(1,204)"],
    ]);
    const star = container.querySelector(".uc-rating-star") as SVGElement;
    expect(star).toHaveAttribute("aria-hidden", "true");
    expect(star).toHaveAttribute("data-size", "sm");
  });

  it("says the five-star scale only to a screen reader, and shows any other scale", () => {
    const { container, rerender } = render(<Rating {...host()} value={4} />);
    expect(container.querySelector(".uc-rating-value")?.textContent).toBe("4.0/5");
    expect(container.querySelector(".uc-rating-value .uc-sr")?.textContent).toBe("/5");
    expect(container.querySelector(".uc-rating-scale")).toBeNull();
    rerender(<Rating {...host()} value={8.6} scale={10} />);
    expect(container.querySelector(".uc-rating-scale")?.textContent).toBe("/10");
    expect(container.querySelector(".uc-rating-value .uc-sr")).toBeNull();
  });

  it("shows halves and tenths to one decimal, and holds a bound value to its scale", () => {
    const shown = (value: unknown, scale?: number) => {
      const { container, unmount } = render(<Rating {...host()} value={value as number} scale={scale} />);
      const text = container.querySelector(".uc-rating-value")?.firstChild?.textContent ?? null;
      unmount();
      return text;
    };
    expect([shown(4.5), shown(4.75), shown(0), shown(5)]).toEqual(["4.5", "4.8", "0.0", "5.0"]);
    expect([shown(7), shown(-2), shown(12, 10)]).toEqual(["5.0", "0.0", "10.0"]);
    // A bound value may arrive as a numeric string; anything else draws nothing.
    expect(shown("4.2")).toBe("4.2");
    for (const odd of ["Excellent", "", null, undefined, Number.NaN, {}]) {
      const { container, unmount } = render(<Rating {...host()} value={odd as number} count={12} label="Good" />);
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });

  it("leaves out a word or a count it was not given, or one that is not a count", () => {
    const { container, rerender } = render(<Rating {...host()} value={4.4} />);
    expect(container.querySelector(".uc-rating-label")).toBeNull();
    expect(container.querySelector(".uc-rating-count")).toBeNull();
    rerender(<Rating {...host()} value={4.4} count={"1,204" as never} label="  " />);
    expect(container.querySelector(".uc-rating-label")).toBeNull();
    expect(container.querySelector(".uc-rating-count")).toBeNull();
    rerender(<Rating {...host()} value={4.4} count={0} />);
    expect(container.querySelector(".uc-rating-count")?.textContent).toBe("(0)");
  });

  it("takes the card's accessible name when it gives one, as one image, and a flex weight", () => {
    const { container } = render(<Rating {...host()} value={4.6} count={1204} weight={1} accessibility={{ label: "Rated 4.6 out of 5 from 1,204 reviews" }} />);
    expect(screen.getByRole("img", { name: "Rated 4.6 out of 5 from 1,204 reviews" })).toBe(container.querySelector(".uc-rating"));
    expect((container.querySelector(".uc-rating") as HTMLElement).style.flex).toBe("1 1 0%");
  });
});

describe("Rating through the real surface", () => {
  it("binds each item's value, count and word", async () => {
    const spec = {
      version: A2UI_VERSION,
      root: "root",
      components: [
        { id: "root", component: "List", children: { componentId: "stay", path: "/stays" } },
        { id: "stay", component: "Rating", value: { path: "rating" }, count: { path: "reviews" }, label: { path: "verdict" } },
      ],
    } as CardSpec;
    const record: CardRecord = {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: "ui_rating000000000000001",
      sessionKey: "agent:main:aa:test",
      projectId: null,
      title: "Stays",
      spec,
      data: { stays: [{ rating: 4.6, reviews: 1204, verdict: "Excellent" }, { rating: 4.4 }] },
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    };
    const { container } = render(<UiSurface card={record} onAction={() => {}} live />);
    await screen.findByText("Excellent");
    expect([...container.querySelectorAll('[data-view="Rating"]')].map((rating) => rating.textContent)).toEqual(["4.6/5Excellent(1,204)", "4.4/5"]);
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
  });
});

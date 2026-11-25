/** @vitest-environment jsdom */
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TopRow } from "./TopRow";

/**
 * The phone's top row puts the page's assistant button before the corner. The corner is the bell alone, unless a page
 * draws its own control beside it (an app's menu on its page, `corner-page-slot.ts`; A-1123-01, 25 Nov 2026): on mai the
 * assistant's button stood at the bell-alone offset and covered the app menu. jsdom lays nothing out, so the corner's
 * width is given.
 */

function cornerWide(px: number) {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-shell-corner-anchor") ? px : 0;
  });
}

function row(corner: boolean) {
  const view = render(
    <TopRow
      toggle={<button type="button">Menu</button>}
      onLaneSlot={() => {}}
      assist={<button type="button">Ask about App</button>}
      corner={corner ? <span data-testid="corner" /> : null}
    />,
  );
  return (view.container.querySelector("[data-phone-assist-slot]") as HTMLElement).style.right;
}

afterEach(() => vi.restoreAllMocks());

describe("the phone's top row", () => {
  it("puts the assistant's button 8px before the bell alone", () => {
    cornerWide(32);
    expect(row(true)).toBe("52px");
  });

  it("puts it clear of a corner with the page's own control beside the bell", () => {
    // The app menu's 32px, the corner's 8px gap and the bell's 32px.
    cornerWide(72);
    expect(row(true)).toBe("92px");
  });

  it("keeps it at the edge where there is no corner", () => {
    cornerWide(72);
    expect(row(false)).toBe("12px");
  });
});

/**
 * The segmented track Segmented and Tabs share (track.tsx): the thumb measured
 * under the chosen item, the fades true to the scroll position, the chosen item
 * brought clear of a fade, and a tooltip on a label cut short. jsdom lays
 * nothing out, so each test gives the elements the geometry a browser would.
 */
import { act, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { useTrack, type ThumbBox } from "./track";

type Box = { left: number; width: number };

/** Give an element the box a browser would lay it out at (row-relative offsets, viewport rect). */
function place(element: HTMLElement, box: Box, row: Box = { left: 0, width: 0 }) {
  Object.defineProperty(element, "offsetLeft", { configurable: true, get: () => box.left - row.left });
  Object.defineProperty(element, "offsetWidth", { configurable: true, get: () => box.width });
  element.getBoundingClientRect = () => ({ left: box.left, right: box.left + box.width, width: box.width, top: 0, bottom: 28, height: 28, x: box.left, y: 0, toJSON: () => ({}) });
}

const KEYS = ["a", "b", "c"];
let seen: ThumbBox | null = null;

function Harness({ chosen: start = "a", geometry }: { chosen?: string; geometry: (key: string) => Box }) {
  const [chosen, setChosen] = useState(start);
  const track = useTrack(KEYS, chosen);
  seen = track.box;
  return (
    <div ref={track.frame} data-testid="frame">
      <div ref={track.row} data-testid="row">
        {track.thumb}
        {KEYS.map((key) => (
          <button
            key={key}
            type="button"
            ref={(element) => {
              if (element) place(element, geometry(key));
              track.item(key)(element);
            }}
            onClick={() => setChosen(key)}
          >
            <span className="uc-track-label">{key}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

const WIDE: Record<string, Box> = { a: { left: 3, width: 90 }, b: { left: 95, width: 120 }, c: { left: 217, width: 80 } };

describe("the segmented track", () => {
  it("puts the thumb under the chosen item, at its offset and width, and follows a new choice", () => {
    const { getAllByRole, container } = render(<Harness geometry={(key) => WIDE[key]} />);
    expect(seen).toEqual({ x: 3, width: 90 });
    const thumb = container.querySelector(".uc-track-thumb");
    expect(thumb).toHaveAttribute("aria-hidden", "true");
    // The thumb belongs to the row and comes before the items, on the layer below them.
    expect(thumb?.parentElement).toBe(container.querySelector('[data-testid="row"]'));
    expect(thumb?.nextElementSibling?.tagName).toBe("BUTTON");
    fireEvent.click(getAllByRole("button")[2]);
    expect(seen).toEqual({ x: 217, width: 80 });
  });

  it("fades only the side of the row that holds items out of view, as the row scrolls", () => {
    const view = { left: 0, width: 200 };
    const scroll = { by: 0 };
    const geometry = (key: string) => ({ left: WIDE[key].left - scroll.by, width: WIDE[key].width });
    const { getByTestId } = render(<Harness geometry={geometry} />);
    const row = getByTestId("row");
    const frame = getByTestId("frame");
    Object.defineProperty(row, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(row, "clientWidth", { configurable: true, value: 200 });
    row.getBoundingClientRect = () => ({ left: view.left, right: view.left + view.width, width: view.width, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => ({}) });
    const relayout = () => {
      for (const button of row.querySelectorAll("button")) place(button as HTMLElement, geometry(button.textContent ?? ""));
    };
    relayout();
    fireEvent.scroll(row);
    expect(frame).not.toHaveAttribute("data-fade-left");
    expect(frame).toHaveAttribute("data-fade-right");
    scroll.by = 100;
    relayout();
    fireEvent.scroll(row);
    expect(frame).toHaveAttribute("data-fade-left");
    expect(frame).not.toHaveAttribute("data-fade-right");
    // A row that fits fades nothing.
    Object.defineProperty(row, "scrollWidth", { configurable: true, value: 200 });
    fireEvent.scroll(row);
    expect(frame).not.toHaveAttribute("data-fade-left");
    expect(frame).not.toHaveAttribute("data-fade-right");
  });

  it("scrolls a chosen item that sits under a fade clear of it, and leaves one in view alone", () => {
    const scrollBy = vi.fn();
    const original = HTMLElement.prototype.scrollBy;
    HTMLElement.prototype.scrollBy = scrollBy as unknown as typeof HTMLElement.prototype.scrollBy;
    const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 200 });
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, right: 200, width: 200, top: 0, bottom: 34, height: 34, x: 0, y: 0, toJSON: () => ({}) });
    try {
      const { getAllByRole } = render(<Harness geometry={(key) => WIDE[key]} />);
      // "a" is in view: nothing scrolls.
      expect(scrollBy).not.toHaveBeenCalled();
      // "c" runs past the row's right edge (217 + 80 > 200): it comes into view, clear of the 24 px fade.
      fireEvent.click(getAllByRole("button")[2]);
      expect(scrollBy).toHaveBeenCalledTimes(1);
      expect(scrollBy.mock.calls[0][0]).toMatchObject({ left: 297 - 200 + 24 });
    } finally {
      HTMLElement.prototype.scrollBy = original;
      HTMLElement.prototype.getBoundingClientRect = rect;
      if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    }
  });

  it("gives an item whose label is cut short its whole label as a tooltip, and takes it away once it fits", () => {
    const widths = { scroll: 240, client: 180 };
    const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => widths.scroll });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => widths.client });
    try {
      const { getAllByRole } = render(<Harness geometry={(key) => WIDE[key]} />);
      expect(getAllByRole("button")[0]).toHaveAttribute("title", "a");
      widths.scroll = 180;
      act(() => {
        fireEvent.click(getAllByRole("button")[1]);
      });
      expect(getAllByRole("button")[0]).not.toHaveAttribute("title");
    } finally {
      if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    }
  });
});

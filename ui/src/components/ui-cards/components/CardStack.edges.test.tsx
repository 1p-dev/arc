/**
 * The fan keeps every card inside the viewport on a desktop (live check 2026-10-12, recheck R19): twelve tall faces at
 * 1280 by 900 reached past the right edge, and past the bottom at 1280 by 720. The fan is drawn under reduced motion
 * here, so each card stands at its pose at once; its box is its turned outline, from the pose (the translate and the
 * tilt) and the card's size. jsdom measures no face, so a card is the tallest a face may be (300 px). A file of its own
 * because Motion reads the reduced-motion preference once per module.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import CardStack from "./CardStack";
import { host } from "./test-host-b";

const plain = window.matchMedia;
const size = { width: window.innerWidth, height: window.innerHeight };

beforeAll(() => {
  window.matchMedia = (query: string) => ({ ...plain(query), matches: query.includes("prefers-reduced-motion") });
});
afterAll(() => {
  window.matchMedia = plain;
});
afterEach(() => {
  Object.assign(window, { innerWidth: size.width, innerHeight: size.height });
});

/** A transform's translate and tilt, as the fan writes them (`translate(Xpx, Ypx) rotate(Rdeg)`). */
function pose(transform: string): { x: number; y: number; r: number } {
  const t = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(transform);
  const r = /rotate\((-?[\d.]+)deg\)/.exec(transform);
  expect(t, transform).toBeTruthy();
  return { x: Number(t![1]), y: Number(t![2]), r: r ? Number(r[1]) : 0 };
}

/** The fan of twelve opened at a viewport's size: each card's turned box, `[left, top, right, bottom]`. */
async function fan(width: number, height: number, count = 12) {
  Object.assign(window, { innerWidth: width, innerHeight: height });
  const view = render(
    <CardStack {...host("stack")} label="Twelve photographs">
      {Array.from({ length: count }, (_, i) => (
        <div key={`p${i + 1}`} id={`p${i + 1}`}>
          Photograph {i + 1}
        </div>
      ))}
    </CardStack>,
  );
  fireEvent.click(screen.getByRole("button", { name: `Open Twelve photographs, ${count} cards` }));
  const dialog = await screen.findByRole("dialog", { name: "Twelve photographs" });
  // Laid out where the deck lies first, then moved to the middle of the viewport (at once, under reduced motion).
  const middle = Math.round((width - 240) / 2);
  await waitFor(() => expect(pose((dialog.querySelector(".uc-fan-anchor") as HTMLElement).style.transform).x).toBe(middle));
  const anchor = pose((dialog.querySelector(".uc-fan-anchor") as HTMLElement).style.transform);
  const boxes = [...dialog.querySelectorAll<HTMLElement>(".uc-fan-card")].map((card) => {
    const { x, y, r } = pose(card.style.transform);
    const t = (Math.abs(r) * Math.PI) / 180;
    const [w, h] = [240, 300];
    const cx = anchor.x + w / 2 + x;
    const cy = anchor.y + h / 2 + y;
    const hx = (w / 2) * Math.cos(t) + (h / 2) * Math.sin(t);
    const hy = (w / 2) * Math.sin(t) + (h / 2) * Math.cos(t);
    return [cx - hx, cy - hy, cx + hx, cy + hy];
  });
  view.unmount();
  return boxes;
}

describe("the fan on a desktop keeps every card inside the viewport (R19)", () => {
  for (const [width, height] of [
    [1280, 900],
    [1280, 720],
    [1024, 640],
    [1920, 1080],
  ]) {
    it(`at ${width} by ${height}: every card of twelve, at its tilt, 12 px inside each edge or more`, async () => {
      const boxes = await fan(width, height);
      expect(boxes).toHaveLength(12);
      // To the half pixel: the fan's middle is a whole pixel, so an odd width moves the fan by half of one.
      const outside = boxes.filter(([left, top, right, bottom]) => left < 11.5 || right > width - 11.5 || bottom > height - 11.5 || top < 0).map((box) => box.map(Math.round));
      expect(outside).toEqual([]);
    });
  }

  it("still spreads the fan: the outer cards stand well apart at 1280, and a small deck keeps its own spread", async () => {
    const twelve = await fan(1280, 900);
    expect(twelve[11][0] - twelve[0][0]).toBeGreaterThan(700);
    // Three cards fit with room to spare: the spread is the fan's own 170 px a step.
    const three = await fan(1280, 900, 3);
    expect(Math.round((three[2][0] + three[2][2]) / 2 - (three[1][0] + three[1][2]) / 2)).toBe(170);
  });
});

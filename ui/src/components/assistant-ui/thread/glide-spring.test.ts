import { describe, expect, it } from "vitest";
import { atRest, pushGlide, stepGlide, type Glide } from "./glide-spring";

const REST: Glide = { x: 0, v: 0 };
const FRAME = 1 / 60;

/** Every position from `from` until rest, one a frame. */
function path(from: Glide, frame = FRAME): number[] {
  const out = [from.x];
  let glide = from;
  for (let i = 0; i < 600 && !atRest(glide); i += 1) {
    glide = stepGlide(glide, frame);
    out.push(glide.x);
  }
  expect(atRest(glide)).toBe(true);
  return out;
}

describe("the glide", () => {
  it("is 95% of the way in about 240 ms and never passes its place", () => {
    const xs = path(pushGlide(REST, 100));
    expect(xs[Math.round(0.24 * 60)]).toBeLessThan(6);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < xs.length; i += 1) expect(xs[i]).toBeLessThanOrEqual(xs[i - 1]);
  });

  it("moves at most a sixth of the whole move in one frame", () => {
    const xs = path(pushGlide(REST, 180));
    for (let i = 1; i < xs.length; i += 1) expect(xs[i - 1] - xs[i]).toBeLessThanOrEqual(30);
  });

  it("carries its speed into the next move", () => {
    let glide = pushGlide(REST, 28);
    for (let i = 0; i < 4; i += 1) glide = stepGlide(glide, FRAME);
    const next = pushGlide(glide, 28);
    expect(next.v).toBe(glide.v);
    expect(next.x).toBe(glide.x + 28);
  });

  it("does not overshoot when a move turns back", () => {
    let glide = pushGlide(REST, 200);
    for (let i = 0; i < 4; i += 1) glide = stepGlide(glide, FRAME);
    // Shrunk to a few pixels short of its place, while still moving fast.
    expect(Math.min(...path(pushGlide(glide, 4 - glide.x)))).toBeGreaterThanOrEqual(0);
  });

  it("follows the same path at another frame rate", () => {
    const at60 = path(pushGlide(REST, 100));
    const at120 = path(pushGlide(REST, 100), FRAME / 2);
    expect(at120[20]).toBeCloseTo(at60[10], 6);
  });
});

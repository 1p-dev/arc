import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownGrowth, selfMoved, takeSelfMoves, writeOwnHeight } from "./self-moving-height";

let frames: FrameRequestCallback[] = [];
/** One animation frame: what was asked for before it, in the order it was asked for. */
const nextFrame = () => {
  const due = frames;
  frames = [];
  for (const call of due) call(0);
};

function setup() {
  document.body.innerHTML = '<div id="root"><p id="above"></p><div id="box"></div><p id="below"></p></div>';
  const at = (id: string) => document.getElementById(id)!;
  const box = at("box");
  // jsdom lays nothing out.
  Object.defineProperty(box, "offsetHeight", { configurable: true, get: () => Number.parseFloat(box.style.height) || 0 });
  box.style.height = "30px";
  return { root: at("root"), above: at("above"), box, below: at("below") };
}

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (call: FrameRequestCallback) => frames.push(call));
});
afterEach(() => {
  // The module's own clean-up runs before the next test.
  for (let i = 0; i < 6; i += 1) nextFrame();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a box that moves by its own height", () => {
  it("lifts what stands above it in a thread held at its end", () => {
    const { root, above, box, below } = setup();
    writeOwnHeight(box, "50px");
    const taken = takeSelfMoves(root);
    expect(selfMoved(taken, above, true)).toBe(20);
    expect(selfMoved(taken, below, true)).toBe(0);
  });

  it("moves only what stands below it when it holds its place", () => {
    const { root, above, box, below } = setup();
    writeOwnHeight(box, "10px", true);
    const taken = takeSelfMoves(root);
    expect(selfMoved(taken, above, true)).toBe(0);
    expect(selfMoved(taken, below, true)).toBe(20);
  });

  it("keeps the note of this frame as older ones are dropped", () => {
    const { root, box } = setup();
    // An animation asks for its next frame before it writes, so it runs before the clean-up in every frame.
    let height = 30;
    const animate = () => {
      requestAnimationFrame(animate);
      writeOwnHeight(box, `${(height += 1)}px`);
    };
    requestAnimationFrame(animate);
    nextFrame();
    takeSelfMoves(root);
    for (let i = 0; i < 4; i += 1) {
      nextFrame();
      expect(ownGrowth(root)).toBe(1);
      takeSelfMoves(root);
    }
    frames = frames.filter((call) => call !== animate);
  });

  it("drops a note nobody took", () => {
    const { root, box } = setup();
    writeOwnHeight(box, "50px");
    for (let i = 0; i < 4; i += 1) nextFrame();
    expect(takeSelfMoves(root)).toEqual([]);
  });
});

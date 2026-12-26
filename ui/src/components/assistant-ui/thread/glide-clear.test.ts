import { describe, expect, it } from "vitest";
import { drawnOffsets, GIVE_PX, haveRoom, limitOverlap, type ClearPiece } from "./glide-clear";

const piece = (top: number, height: number, x = 0, extra: Partial<ClearPiece> = {}): ClearPiece => ({ top, height, x, room: 0, waiting: false, whole: true, ...extra });

describe("drawnOffsets", () => {
  it("draws every piece at its own offset while none lies over the next", () => {
    expect(drawnOffsets([piece(0, 20, 5), piece(20, 20, 5), piece(40, 20, 9)])).toEqual([5, 5, 9]);
  });

  it("lets text into the room under it without moving the footer", () => {
    expect(drawnOffsets([piece(0, 52, 26, { room: 30 }), piece(82, 30, 0)])).toEqual([26, 0]);
  });

  it("moves the footer down by what the text needs beyond its room", () => {
    expect(drawnOffsets([piece(0, 78, 52, { room: 30 }), piece(108, 30, 0)])).toEqual([52, 22]);
  });
});

describe("shown text above a block that still waits", () => {
  const GAP = 4;
  const text = (x: number) => piece(0, 100, x);
  const waiting = (x: number) => piece(104, 26, x, { waiting: true, room: 30 });
  const footer = piece(164, 30, 0);
  const gapOf = (xs: number[]) => footer.top + xs[2] - (100 + xs[0]);

  it("keeps the finished reply's gap to the footer", () => {
    const xs = drawnOffsets([text(92), waiting(92), footer]);
    expect(xs).toEqual([92, 92, 32]);
    expect(gapOf(xs)).toBe(GAP);
  });

  it("lets the text into the waiting block's place and the room without moving the footer", () => {
    expect(drawnOffsets([text(60), waiting(60), footer])).toEqual([60, 60, 0]);
  });

  it("rises, the waiting block with it, when the footer has given all it may", () => {
    const pieces = [text(140), waiting(140), { ...footer }];
    limitOverlap(pieces);
    expect(pieces[1].x).toBe(pieces[0].x);
    expect(gapOf(drawnOffsets(pieces))).toBeGreaterThanOrEqual(GAP);
  });
});

describe("limitOverlap", () => {
  it("never leaves text over the footer, however fast it grows", () => {
    const pieces = [piece(0, 20, 200), piece(20, 200, 200, { room: 30 }), piece(250, 30, 0)];
    limitOverlap(pieces);
    const xs = drawnOffsets(pieces);
    expect(xs[1]).toBeLessThanOrEqual(xs[2] + 30);
    expect(xs[2]).toBeLessThanOrEqual(GIVE_PX);
    // The rows above rise with it, so nothing is torn apart.
    expect(xs[0]).toBe(xs[1]);
  });

  it("brings down a footer drawn above its place before it lifts the text", () => {
    const pieces = [piece(0, 100, 0), piece(100, 30, -60)];
    limitOverlap(pieces);
    expect(pieces[0].x).toBe(0);
    const xs = drawnOffsets(pieces);
    expect(xs[1]).toBeGreaterThanOrEqual(xs[0]);
  });

  it("has nothing to keep clear of when only a waiting piece is below", () => {
    const pieces = [piece(0, 100, 90), piece(100, 30, 0, { waiting: true })];
    limitOverlap(pieces);
    expect(pieces[0].x).toBe(90);
  });
});

describe("haveRoom", () => {
  const ready = (pieces: ClearPiece[], bottom = 1000) => haveRoom(pieces, drawnOffsets(pieces), bottom);

  it("keeps a new piece waiting while it would lie over the one below", () => {
    expect(ready([piece(0, 100, 60, { waiting: true }), piece(100, 30, 0)])[0]).toBe(false);
    expect(ready([piece(0, 100, 0, { waiting: true }), piece(100, 30, 0)])[0]).toBe(true);
  });

  it("counts the room under a running reply's text", () => {
    expect(ready([piece(0, 100, 28, { waiting: true, room: 30 }), piece(130, 30, 0)])[0]).toBe(true);
  });

  it("keeps the last piece waiting until it ends inside the view", () => {
    expect(ready([piece(900, 80, 40, { waiting: true })])[0]).toBe(false);
    expect(ready([piece(900, 80, 19, { waiting: true })])[0]).toBe(true);
  });

  it("lets a new message come up from under the end of the view at once", () => {
    expect(ready([piece(900, 80, 170, { waiting: true, whole: false })])[0]).toBe(true);
  });

  it("looks past a piece that is itself still waiting", () => {
    expect(ready([piece(0, 50, 10, { waiting: true }), piece(50, 50, 10, { waiting: true }), piece(100, 30, 0)])).toEqual([false, false, false]);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

type Pace = typeof import("./motion-pace");
let pace: Pace;
let now = 0;

/** `count` frames of a move, each `ms` long. */
const frames = (count: number, ms: number) => {
  for (let i = 0; i < count; i += 1) pace.noteMotionFrame(ms, (now += ms));
};

beforeEach(async () => {
  vi.resetModules();
  now = 1_000;
  pace = await import("./motion-pace");
});

describe("the pace of motion", () => {
  it("moves on a device that keeps up", () => {
    frames(1_000, 16.7);
    expect(pace.placesAtOnce(now)).toBe(false);
  });

  it("is not put off by a long frame now and then", () => {
    for (let i = 0; i < 20; i += 1) {
      frames(1, 400);
      frames(12, 16.7);
    }
    expect(pace.placesAtOnce(now)).toBe(false);
  });

  it("places at once when frames keep coming late, and tries again after a while", () => {
    for (let i = 0; i < 4; i += 1) {
      frames(5, 16.7);
      frames(1, 50);
    }
    expect(pace.placesAtOnce(now)).toBe(true);
    expect(pace.placesAtOnce(now + 9_000)).toBe(true);
    expect(pace.placesAtOnce(now + 10_001)).toBe(false);
  });

  it("waits longer after each try that fails, up to a limit, and forgets it once the device keeps up", () => {
    const fail = () => {
      frames(4, 50);
      let waited = 0;
      while (pace.placesAtOnce(now)) {
        now += 1_000;
        waited += 1;
      }
      return waited;
    };
    expect([fail(), fail(), fail(), fail(), fail(), fail()]).toEqual([10, 20, 40, 80, 160, 160]);
    frames(300, 16.7);
    expect(fail()).toBe(10);
  });
});

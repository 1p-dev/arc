import { describe, expect, it } from "vitest";
import {
  REVEAL_CATCH_UP_MS,
  REVEAL_MAX_FRAME_MS,
  REVEAL_MIN_CHARS_PER_SECOND,
  nextRevealLength,
  wholeWordsLength,
} from "@/lib/stream-reveal";

const FRAME_MS = 1000 / 60;

/**
 * A model writing `charsPerSecond`, delivered every `deliveryMs`, watched at
 * 60 fps for `seconds`. Returns the worst backlog seen and what was left
 * unrevealed when the run ended (the size of the final jump).
 */
function watch(
  charsPerSecond: number,
  seconds: number,
  step: (shown: number, target: number, elapsedMs: number) => number,
  deliveryMs = 150,
) {
  let shown = 0;
  let target = 0;
  let worstBacklog = 0;
  let nextDeliveryAt = deliveryMs;
  const endAt = seconds * 1000;
  for (let now = FRAME_MS; now <= endAt; now += FRAME_MS) {
    while (nextDeliveryAt <= now) {
      target = Math.floor((charsPerSecond * nextDeliveryAt) / 1000);
      nextDeliveryAt += deliveryMs;
    }
    shown = step(shown, target, FRAME_MS);
    worstBacklog = Math.max(worstBacklog, target - shown);
  }
  return { worstBacklog, leftAtEnd: target - shown, target };
}

const oldFixedRate = (shown: number, target: number) => Math.min(shown + 3, target);

describe("nextRevealLength", () => {
  it("never passes the target, never shrinks, and always advances while behind", () => {
    expect(nextRevealLength(10, 10, FRAME_MS)).toBe(10);
    expect(nextRevealLength(12, 10, FRAME_MS)).toBe(10);
    expect(nextRevealLength(9, 10, FRAME_MS)).toBe(10);
    expect(nextRevealLength(0, 1, 0.001)).toBe(1);
    expect(nextRevealLength(0, 5000, Number.NaN)).toBeGreaterThan(0);
  });

  it("types a small backlog at the old gentle pace", () => {
    // 20 characters behind at 60 fps: the floor rate decides, 3 to 4 a frame.
    const next = nextRevealLength(100, 120, FRAME_MS);
    expect(next - 100).toBeGreaterThanOrEqual(3);
    expect(next - 100).toBeLessThanOrEqual(4);
    expect(REVEAL_MIN_CHARS_PER_SECOND).toBe(180);
  });

  it("types a large backlog faster, in proportion to it", () => {
    const small = nextRevealLength(0, 300, FRAME_MS);
    const large = nextRevealLength(0, 3000, FRAME_MS);
    expect(large).toBeGreaterThan(small * 5);
    // About a frame's share of the catch-up window.
    expect(large).toBe(Math.ceil((3000 * FRAME_MS) / REVEAL_CATCH_UP_MS));
  });

  it("counts a very long frame as a bounded one, so a returning tab eases in", () => {
    const afterHiddenTab = nextRevealLength(0, 9000, 60_000);
    expect(afterHiddenTab).toBe(Math.ceil((9000 * REVEAL_MAX_FRAME_MS) / REVEAL_CATCH_UP_MS));
    expect(afterHiddenTab).toBeLessThan(9000);
  });

  it("keeps the pace when frames run long (time-based, not frame-based)", () => {
    // Same wall-clock second at 60 fps and at 20 fps reveals a similar amount.
    const run = (frameMs: number) => {
      let shown = 0;
      for (let t = 0; t < 1000; t += frameMs) shown = nextRevealLength(shown, 100_000, frameMs);
      return shown;
    };
    const fast = run(FRAME_MS);
    const slow = run(50);
    expect(Math.abs(fast - slow) / fast).toBeLessThan(0.1);
  });
});

describe("a fast model watched for 20 seconds", () => {
  it("left the old fixed rate thousands of characters behind, landing at once at the end", () => {
    const old = watch(600, 20, oldFixedRate);
    expect(old.leftAtEnd).toBeGreaterThan(8000);
  });

  it("stays a fraction of a second behind under the new rule, with almost nothing left at the end", () => {
    const now = watch(600, 20, nextRevealLength);
    // 600 characters a second over a 300 ms window, plus one delivery step.
    expect(now.worstBacklog).toBeLessThan(400);
    expect(now.leftAtEnd).toBeLessThan(400);
  });

  it("does not speed up a slow model", () => {
    let largestStep = 0;
    watch(100, 10, (shown, target, elapsedMs) => {
      const next = nextRevealLength(shown, target, elapsedMs);
      largestStep = Math.max(largestStep, next - shown);
      return next;
    });
    expect(largestStep).toBeLessThanOrEqual(4);
  });
});

describe("wholeWordsLength", () => {
  const shown = (text: string, length: number) => text.slice(0, wholeWordsLength(text, length));

  it("shows a word only once it is whole", () => {
    expect(shown("Friday is busy", 3)).toBe("");
    expect(shown("Friday is busy", 6)).toBe("Friday");
    expect(shown("Friday is busy", 8)).toBe("Friday ");
  });

  it("holds the last word back, since the model may still be writing it", () => {
    expect(shown("Friday is bus", 13)).toBe("Friday is ");
  });

  it("does not wait for something too long to be a word", () => {
    const address = `See ${"x".repeat(60)}`;
    expect(shown(address, 50)).toBe(address.slice(0, 50));
  });

  it("does not wait in a script written without spaces", () => {
    expect(shown("\u4eca\u65e5\u306f\u91d1\u66dc\u65e5", 3)).toHaveLength(3);
  });

  it("holds a picture and a link's address back until they are whole", () => {
    const picture = "Here it is:\n\n![Takings by day](/files/takings chart.png)\n\nDone.";
    const end = picture.indexOf(")") + 1;
    expect(shown(picture, end - 6)).toBe("Here it is:");
    expect(shown(picture, end + 1)).toContain("chart.png)");
    const link = "See [the notes](https://example.com/a/long/address) first.";
    expect(shown(link, 40)).toBe("See [the notes");
    expect(shown(link, link.length - 1)).toContain("address) ");
  });

  it("does not open a reply with a bare mark", () => {
    expect(shown("- Monday", 3)).toBe("");
    expect(shown("- Monday was quiet", 9)).toBe("- Monday ");
  });

  it("never draws a list, heading or quote mark with nothing after it", () => {
    for (const mark of ["- ", "* ", "1. ", "## ", "> ", ""]) {
      const text = `Takings:\n${mark}Monday`;
      expect(shown(text, "Takings:\n".length + mark.length + 2)).toBe("Takings:");
    }
  });
});

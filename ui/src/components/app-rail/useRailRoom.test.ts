import { describe, expect, it } from "vitest";
import { railScrolls } from "./useRailRoom";

/** The desktop's rail with Trash at its foot: five entries at the top (with Search), and more in the middle than ever fits. */
const FULL = { top: 344, middle: 900, foot: 142 };
const at = (windowHeight: number, over: Partial<typeof FULL> = {}) => railScrolls({ ...FULL, ...over, room: windowHeight - 48 });

describe("what scrolls on the rail", () => {
  it("is the middle, while two of its entries are in sight, with five or four entries at the top", () => {
    expect(at(1080)).toBe("middle");
    expect(at(694)).toBe("middle");
    expect(at(693)).toBe("top-and-middle");
    // Without Search (four entries at the top, 274px) and with Trash at the foot (142px).
    expect(at(624, { top: 274 })).toBe("middle");
    expect(at(623, { top: 274 })).toBe("top-and-middle");
    // Without Search and without Trash (card alone at the foot, 72px).
    expect(at(554, { top: 274, foot: 72 })).toBe("middle");
    expect(at(553, { top: 274, foot: 72 })).toBe("top-and-middle");
  });

  it("is the top with the middle in a low window, and the foot stands", () => {
    for (const height of [560, 470]) {
      expect(at(height), `${height} five top with Trash`).toBe("top-and-middle");
      expect(at(height, { foot: 72 }), `${height} five top without Trash`).toBe("top-and-middle");
      expect(at(height, { top: 274 }), `${height} four top with Trash`).toBe("top-and-middle");
      if (height < 554) {
        expect(at(height, { top: 274, foot: 72 }), `${height} four top without Trash`).toBe("top-and-middle");
      }
    }
  });

  it("leaves the top where it is while a short middle is whole", () => {
    expect(at(624, { middle: 64 })).toBe("middle");
    expect(at(623, { middle: 64 })).toBe("top-and-middle");
  });

  it("is all of it where not even one entry has room over the foot", () => {
    expect(at(267)).toBe("top-and-middle");
    expect(at(266)).toBe("all");
    expect(at(197, { foot: 72 })).toBe("top-and-middle");
    expect(at(196, { foot: 72 })).toBe("all");
  });

  it("is the middle while nothing is laid out", () => {
    expect(railScrolls({ room: 0, top: 0, middle: 0, foot: 0 })).toBe("middle");
  });
});

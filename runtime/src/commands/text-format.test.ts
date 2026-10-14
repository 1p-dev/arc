import { describe, expect, it } from "vitest";
import { shortenText } from "./text-format.js";

describe("shortenText", () => {
  it("returns original text when it fits", () => {
    expect(shortenText("openclaw", 16)).toBe("openclaw");
  });

  it("truncates and appends ellipsis when over limit", () => {
    expect(shortenText("player-one-status-output", 10)).toBe("player-one-…");
  });

  it("counts multi-byte characters correctly", () => {
    expect(shortenText("hello🙂world", 7)).toBe("hello🙂…");
  });
});

import { describe, expect, it } from "vitest";
import { shortenText } from "./text-format.js";

describe("shortenText", () => {
  it("returns original text when it fits", () => {
    expect(shortenText("player-one", 16)).toBe("player-one");
  });

  it("truncates and appends ellipsis when over limit", () => {
    expect(shortenText("player-one-status-output", 12)).toBe("player-one-…");
  });

  it("counts multi-byte characters correctly", () => {
    expect(shortenText("hello🙂world", 7)).toBe("hello🙂…");
  });
});

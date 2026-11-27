import { describe, expect, it } from "vitest";
import { DEFAULT_TAGLINE, pickTagline } from "./tagline.js";

describe("pickTagline", () => {
  it("returns empty string when mode is off", () => {
    expect(pickTagline({ mode: "off" })).toBe("");
  });

  it("returns the product tagline when mode is default", () => {
    expect(DEFAULT_TAGLINE).toBe("AI you get to keep.");
    expect(pickTagline({ mode: "default" })).toBe("AI you get to keep.");
  });

  it("keeps PLAYER_ONE_TAGLINE_INDEX behavior in random mode", () => {
    const value = pickTagline({
      mode: "random",
      env: { PLAYER_ONE_TAGLINE_INDEX: "0" } as NodeJS.ProcessEnv,
    });
    expect(value.length).toBeGreaterThan(0);
    expect(value).not.toBe(DEFAULT_TAGLINE);
  });
});

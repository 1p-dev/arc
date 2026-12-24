import { describe, expect, it } from "vitest";
import { extractToolErrorMessage, sanitizeToolResult } from "./pi-embedded-subscribe.tools.js";

describe("extractToolErrorMessage", () => {
  it("ignores non-error status values", () => {
    expect(extractToolErrorMessage({ details: { status: "0" } })).toBeUndefined();
    expect(extractToolErrorMessage({ details: { status: "completed" } })).toBeUndefined();
    expect(extractToolErrorMessage({ details: { status: "ok" } })).toBeUndefined();
  });

  it("keeps error-like status values", () => {
    expect(extractToolErrorMessage({ details: { status: "failed" } })).toBe("failed");
    expect(extractToolErrorMessage({ details: { status: "timeout" } })).toBe("timeout");
  });
});

describe("sanitizeToolResult", () => {
  it("drops a sound read's reference to the file, and keeps its text", () => {
    const block = { type: "text", text: "Audio file [audio/wav]: clip.wav" };
    expect(sanitizeToolResult({ content: [{ ...block, playedSound: { path: "/srv/clip.wav" } }] })).toEqual({
      content: [block],
    });
  });
});

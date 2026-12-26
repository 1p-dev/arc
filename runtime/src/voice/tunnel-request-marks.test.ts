import { describe, expect, it } from "vitest";
import { beginVoiceTunnelRequest, isVoiceTunnelRequestMark } from "./tunnel-request-marks.js";

describe("voice connection request marks", () => {
  it("recognises an issued mark until it is ended", () => {
    const issued = beginVoiceTunnelRequest();
    expect(isVoiceTunnelRequestMark(issued.mark)).toBe(true);
    issued.end();
    expect(isVoiceTunnelRequestMark(issued.mark)).toBe(false);
  });

  it("keeps each mark apart: ending one leaves another open", () => {
    const first = beginVoiceTunnelRequest();
    const second = beginVoiceTunnelRequest();
    try {
      expect(first.mark).not.toBe(second.mark);
      first.end();
      expect(isVoiceTunnelRequestMark(first.mark)).toBe(false);
      expect(isVoiceTunnelRequestMark(second.mark)).toBe(true);
    } finally {
      second.end();
    }
  });

  it.each([
    ["a value this process never issued", "3f1d9c2e-8a7b-4c55-9e0a-1b2c3d4e5f60"],
    ["an empty string", ""],
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["an array", ["x"]],
  ])("does not recognise %s", (_, value) => {
    expect(isVoiceTunnelRequestMark(value)).toBe(false);
  });

  it("does not recognise an open mark repeated in a header array", () => {
    const open = beginVoiceTunnelRequest();
    try {
      expect(isVoiceTunnelRequestMark([open.mark])).toBe(false);
    } finally {
      open.end();
    }
  });
});

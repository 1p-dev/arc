import { describe, expect, it } from "vitest";
import { isTelephonyRoutingScope, TELEPHONY_TURN_ROUTING } from "./routing-scope.js";

describe("the telephony routing scope", () => {
  it("declares the voice surface and the telephony scope for a caller's turn, and nothing about model or thinking", () => {
    expect(TELEPHONY_TURN_ROUTING).toEqual({ surface: "voice", voiceMode: true, scope: "telephony" });
    expect(isTelephonyRoutingScope("telephony")).toBe(true);
    expect(isTelephonyRoutingScope(" telephony ")).toBe(true);
    expect(isTelephonyRoutingScope("voice")).toBe(false);
    expect(isTelephonyRoutingScope(undefined)).toBe(false);
  });
});

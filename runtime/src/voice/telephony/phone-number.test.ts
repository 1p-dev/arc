import { describe, expect, it } from "vitest";
import { PHONE_NUMBER_FORM, samePhoneNumber, toE164 } from "./phone-number.js";

describe("telephone numbers reduce to E.164", () => {
  it("reads the four forms the operator and the provider use as one number", () => {
    const forms = ["+442079460123", "0044 20 79460123", "+44 20 7946 0123", "(+44) 20-7946-0123"];
    for (const form of forms) {
      expect(toE164(form), form).toBe("+442079460123");
    }
    for (const left of forms) {
      for (const right of forms) {
        expect(samePhoneNumber(left, right), `${left} vs ${right}`).toBe(true);
      }
    }
    expect(toE164("+44 (0)20 7946-0000")).toBe("+442079460000");
    expect(toE164("0044 7400 123456")).toBe("+447400123456");
  });

  it("refuses a national number, an invalid one and anything that is not a number", () => {
    expect(toE164("02079460123")).toBeUndefined();
    expect(toE164("07400 123456")).toBeUndefined();
    expect(toE164("+1")).toBeUndefined();
    expect(toE164("+999999999999999")).toBeUndefined();
    expect(toE164("call me")).toBeUndefined();
    expect(toE164("   ")).toBeUndefined();
    expect(samePhoneNumber("02079460123", "02079460123")).toBe(false);
    expect(samePhoneNumber("+442079460123", undefined)).toBe(false);
    expect(samePhoneNumber("+442079460123", "+442079460124")).toBe(false);
    expect(PHONE_NUMBER_FORM).toContain("+442079460123");
  });
});

import { describe, expect, it } from "vitest";
import { buildTelegramExecApprovalButtons } from "./approval-buttons.js";

describe("telegram approval buttons", () => {
  it("offers Once, Always and No on one row, as the web card does", () => {
    expect(buildTelegramExecApprovalButtons("fbd8daf7")).toEqual([
      [
        { text: "Once", callback_data: "/approve fbd8daf7 allow-once" },
        { text: "Always", callback_data: "/approve fbd8daf7 allow-always" },
        { text: "No", callback_data: "/approve fbd8daf7 deny" },
      ],
    ]);
  });

  it("leaves Always out where the request cannot keep it (a recursive forced delete)", () => {
    expect(buildTelegramExecApprovalButtons("fbd8daf7", ["allow-once", "deny"])).toEqual([
      [
        { text: "Once", callback_data: "/approve fbd8daf7 allow-once" },
        { text: "No", callback_data: "/approve fbd8daf7 deny" },
      ],
    ]);
  });

  it("skips buttons when callback_data exceeds Telegram limit", () => {
    expect(buildTelegramExecApprovalButtons(`a${"b".repeat(60)}`)).toBeUndefined();
  });
});

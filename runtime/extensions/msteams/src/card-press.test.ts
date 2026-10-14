import { describe, expect, it } from "vitest";
import { MSTEAMS_BUTTON_VALUE_KEY, resolveMSTeamsCardPressText } from "./card-press.js";

describe("resolveMSTeamsCardPressText", () => {
  it("reads the value of a button Player One rendered", () => {
    expect(resolveMSTeamsCardPressText({ [MSTEAMS_BUTTON_VALUE_KEY]: "opr:req-1:0", msteams: { type: "x" } })).toBe(
      "opr:req-1:0",
    );
  });

  it("reads the value of a button posted before the rename, under its old key (ruling 45)", () => {
    // Literal on purpose: Teams hands back the card as it was posted.
    expect(resolveMSTeamsCardPressText({ easyButton: " opr:req-1:0 ", msteams: { type: "x" } })).toBe("opr:req-1:0");
    expect(resolveMSTeamsCardPressText({ easyButton: "old", [MSTEAMS_BUTTON_VALUE_KEY]: "new" })).toBe("new");
  });

  it("takes a bare string value as it is", () => {
    expect(resolveMSTeamsCardPressText("  exa:allow-once:ap-1 ")).toBe("exa:allow-once:ap-1");
  });

  it("passes an agent card's data on as compact JSON, without Teams' own key", () => {
    expect(resolveMSTeamsCardPressText({ action: "approve", id: 5, msteams: { type: "invoke" } })).toBe(
      '{"action":"approve","id":5}',
    );
  });

  it("says nothing for a press that carries nothing", () => {
    expect(resolveMSTeamsCardPressText(undefined)).toBeUndefined();
    expect(resolveMSTeamsCardPressText("   ")).toBeUndefined();
    expect(resolveMSTeamsCardPressText({ msteams: { type: "x" } })).toBeUndefined();
    expect(resolveMSTeamsCardPressText([1, 2])).toBeUndefined();
  });

  it("cuts a long press short", () => {
    expect(resolveMSTeamsCardPressText({ text: "x".repeat(10_000) })?.length).toBe(4000);
  });
});

/**
 * A question's choices on every channel (`runtime/src/channels/operator/choices.ts`):
 * buttons where the channel renders them, a numbered list elsewhere, and a
 * reply of a number or of a choice's text picking that choice.
 */

import { describe, expect, it } from "vitest";
import {
  normaliseOperatorOptions,
  numberedOperatorOptions,
  operatorOptionButtons,
  parseOperatorChoiceValue,
  resolveOperatorChoiceAnswer,
} from "../../runtime/src/channels/operator/choices.js";

describe("operator choices", () => {
  it("keeps two to ten distinct, trimmed, short choices", () => {
    expect(normaliseOperatorOptions([" Yes ", "No", "yes", "", 7 as unknown as string])).toEqual(["Yes", "No"]);
    expect(normaliseOperatorOptions(["only one"])).toBeUndefined();
    expect(normaliseOperatorOptions(undefined)).toBeUndefined();
    expect(normaliseOperatorOptions(Array.from({ length: 12 }, (_, i) => `choice ${i}`))).toHaveLength(10);
    expect(normaliseOperatorOptions(["x".repeat(80), "y"])?.[0]).toHaveLength(60);
  });

  it("numbers the choices for a channel without buttons", () => {
    expect(numberedOperatorOptions(["Ship it", "Hold"])).toBe("1. Ship it\n2. Hold");
  });

  it("gives each button a value naming the request and the choice, inside Telegram's 64 bytes", () => {
    const interactive = operatorOptionButtons("op_muie1yxr_e2faf401", ["Ship it", "Hold"]);
    expect(interactive).toEqual({
      blocks: [
        {
          type: "buttons",
          buttons: [
            { label: "Ship it", value: "opr:op_muie1yxr_e2faf401:0" },
            { label: "Hold", value: "opr:op_muie1yxr_e2faf401:1" },
          ],
        },
      ],
    });
    for (const button of (interactive.blocks[0] as { buttons: Array<{ value: string }> }).buttons) {
      expect(Buffer.byteLength(button.value)).toBeLessThanOrEqual(64);
    }
  });

  it("reads a pressed button's value back, and nothing else", () => {
    expect(parseOperatorChoiceValue("opr:op_abc_123:1")).toEqual({ requestId: "op_abc_123", index: 1 });
    expect(parseOperatorChoiceValue(" opr:op_abc_123:0 ")).toEqual({ requestId: "op_abc_123", index: 0 });
    expect(parseOperatorChoiceValue("opr:op_abc_123")).toBeNull();
    expect(parseOperatorChoiceValue("please opr:op_abc_123:1")).toBeNull();
    expect(parseOperatorChoiceValue(undefined)).toBeNull();
  });

  it("takes a number or a choice's text as that choice, and anything else as written", () => {
    const options = ["Ship it", "Hold"];
    expect(resolveOperatorChoiceAnswer(options, "2")).toBe("Hold");
    expect(resolveOperatorChoiceAnswer(options, "1.")).toBe("Ship it");
    expect(resolveOperatorChoiceAnswer(options, "ship IT")).toBe("Ship it");
    expect(resolveOperatorChoiceAnswer(options, "3")).toBe("3");
    expect(resolveOperatorChoiceAnswer(options, "hold until Monday")).toBe("hold until Monday");
    expect(resolveOperatorChoiceAnswer(undefined, " 2 ")).toBe("2");
  });
});

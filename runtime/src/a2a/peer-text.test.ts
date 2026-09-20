import { describe, expect, it } from "vitest";
import {
  A2A_DISPLAY_NAME_MAX_CHARS,
  A2A_SHARE_DESCRIPTION_MAX_CHARS,
  readA2aDisplayName,
  readA2aShareDescription,
} from "./peer-text.js";

const BIDI_OVERRIDE = "‮";
const ZERO_WIDTH_JOINER = "‍";

describe("text somebody else wrote", () => {
  it("takes an ordinary name and trims it", () => {
    expect(readA2aDisplayName("Rae")).toBe("Rae");
    expect(readA2aDisplayName("  Rae  ")).toBe("Rae");
    expect(readA2aDisplayName("")).toBeNull();
    expect(readA2aDisplayName("   ")).toBeNull();
    expect(readA2aDisplayName(undefined)).toBeNull();
    expect(readA2aDisplayName(42)).toBeNull();
  });

  it("counts code points, so an emoji name is not held to half the length", () => {
    expect(readA2aDisplayName("x".repeat(A2A_DISPLAY_NAME_MAX_CHARS))).not.toBeNull();
    expect(readA2aDisplayName("x".repeat(A2A_DISPLAY_NAME_MAX_CHARS + 1))).toBeNull();
    // Each of these is two UTF-16 units and one code point.
    expect(readA2aDisplayName("\u{1F600}".repeat(A2A_DISPLAY_NAME_MAX_CHARS))).not.toBeNull();
  });

  it("refuses the characters that make one string render as another", () => {
    // A bidirectional override reorders what a reader sees without changing
    // what the string is, which is the classic way to disguise a label.
    expect(readA2aDisplayName(`Rae${BIDI_OVERRIDE}x`)).toBeNull();
    expect(readA2aDisplayName("Rae‎")).toBeNull();
    expect(readA2aDisplayName("Rae⁦x⁩")).toBeNull();
    // But not the zero-width joiner, which is part of ordinary names and emoji.
    expect(readA2aDisplayName(`a${ZERO_WIDTH_JOINER}b`)).toBe(`a${ZERO_WIDTH_JOINER}b`);
  });

  it("refuses a newline in a NAME rather than folding it", () => {
    // The rule the envelope has had since a peer's label first reached a chat:
    // a name is rendered into a one-line marker, and a newline in it lets the
    // label read as a second instruction. Folding would be repairing, and a
    // repaired name is a name nobody has under an attribution claiming to be
    // exact.
    expect(readA2aDisplayName("Da\nna")).toBeNull();
    expect(readA2aDisplayName("Da\rna")).toBeNull();
    expect(readA2aDisplayName("Da\tna")).toBeNull();
  });

  it("folds a newline in a DESCRIPTION, which is a paragraph on a card", () => {
    // The one normalization, and the reason it is opt-in: somebody pasting two
    // lines into a description box has made a formatting choice. Everything
    // else is still refused.
    expect(readA2aShareDescription("Research\nand writing")).toBe("Research and writing");
    expect(readA2aShareDescription("Research\r\n\r\nand writing")).toBe("Research and writing");
    expect(readA2aShareDescription(`Research${BIDI_OVERRIDE}`)).toBeNull();
    expect(readA2aShareDescription("x".repeat(A2A_SHARE_DESCRIPTION_MAX_CHARS))).not.toBeNull();
    expect(readA2aShareDescription("x".repeat(A2A_SHARE_DESCRIPTION_MAX_CHARS + 1))).toBeNull();
  });

  it("gives a description more room than a name, and both are bounded", () => {
    expect(A2A_SHARE_DESCRIPTION_MAX_CHARS).toBeGreaterThan(A2A_DISPLAY_NAME_MAX_CHARS);
    // The control: a description of a name's length passes the name reader
    // too, so the two bounds are not accidentally the same number.
    expect(readA2aDisplayName("x".repeat(A2A_SHARE_DESCRIPTION_MAX_CHARS))).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import {
  describeInstructionFileTooLarge,
  describeInstructionPromptCut,
  fitInstructionToPrompt,
  INSTRUCTION_PROMPT_MAX_CHARS,
  instructionFileSaveRefusal,
  instructionPromptWarning,
  measureInstructionPromptCut,
} from "./prompt-limit.js";

// old tracker #859: a 20,088-character AGENTS.md reached the prompt as about
// 18,110 characters, with nothing logged and nothing shown to the operator.
describe("the always-on instruction prompt limit", () => {
  it("carries a file at the limit whole", () => {
    const atLimit = "x".repeat(INSTRUCTION_PROMPT_MAX_CHARS);
    expect(measureInstructionPromptCut(atLimit)).toBeNull();
    expect(fitInstructionToPrompt("AGENTS.md", atLimit)).toEqual({ content: atLimit, cut: null });
    expect(instructionPromptWarning("AGENTS.md", `  ${atLimit}\n\n`)).toBeNull();
  });

  it("leaves out only what is over the limit, from the middle, and says which characters", () => {
    const content = `${"h".repeat(20_000)}${"m".repeat(88)}${"t".repeat(5_000)}`;

    const { content: fitted, cut } = fitInstructionToPrompt("AGENTS.md", content);

    expect(cut).toEqual({
      chars: 25_088,
      maxChars: 25_000,
      keptHeadChars: 20_000,
      keptTailChars: 5_000,
      cutFromChar: 20_001,
      cutToChar: 20_088,
      cutChars: 88,
    });
    // The first cut (#859) kept 70% + 20% of the limit and dropped far more
    // than the overrun; now the head and tail together are the limit.
    expect(fitted.startsWith("h".repeat(20_000))).toBe(true);
    expect(fitted.endsWith("t".repeat(5_000))).toBe(true);
    expect(fitted).not.toContain("mmmm");
    expect(fitted).toContain("…[88 characters of AGENTS.md left out here (characters 20,001 to 20,088)");
  });

  it("describes the cut in one sentence the operator and the agent both read", () => {
    const cut = measureInstructionPromptCut("x".repeat(25_088));
    expect(describeInstructionPromptCut("AGENTS.md", cut!)).toBe(
      "AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
        "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.",
    );
  });

  it("measures a save the way the prompt reads the file, without surrounding whitespace", () => {
    expect(instructionPromptWarning("ALL-AGENTS.md", `\n\n${"x".repeat(25_000)}\n\n\n`)).toBeNull();
    expect(instructionPromptWarning("ALL-AGENTS.md", "x".repeat(25_001))).toContain(
      "ALL-AGENTS.md is 25,001 characters",
    );
  });

  it("refuses a save over the limit in a sentence an agent can act on", () => {
    expect(describeInstructionFileTooLarge("AGENTS.md", 27_310, 25_000)).toBe(
      "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
        "(move detail into a skill or a referenced file) and save again.",
    );
    expect(instructionFileSaveRefusal("ROLE.md", `  ${"x".repeat(25_000)}\n`)).toBeNull();
    expect(instructionFileSaveRefusal("ROLE.md", "x".repeat(25_001))).toContain("Shorten it by 1 characters");
  });
});

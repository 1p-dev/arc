import { describe, expect, it } from "vitest";
import {
  describeInstructionPromptCut,
  fitInstructionToPrompt,
  INSTRUCTION_PROMPT_MAX_CHARS,
  instructionPromptWarning,
  measureInstructionPromptCut,
} from "./prompt-limit.js";

// agency-agent#859: a 20,088-character AGENTS.md reached the prompt as about
// 18,110 characters, with nothing logged and nothing shown to the operator.
describe("the always-on instruction prompt limit", () => {
  it("carries a file at the limit whole", () => {
    const atLimit = "x".repeat(INSTRUCTION_PROMPT_MAX_CHARS);
    expect(measureInstructionPromptCut(atLimit)).toBeNull();
    expect(fitInstructionToPrompt("AGENTS.md", atLimit)).toEqual({ content: atLimit, cut: null });
    expect(instructionPromptWarning("AGENTS.md", `  ${atLimit}\n\n`)).toBeNull();
  });

  it("leaves out only what is over the limit, from the middle, and says which characters", () => {
    const content = `${"h".repeat(16_000)}${"m".repeat(88)}${"t".repeat(4_000)}`;

    const { content: fitted, cut } = fitInstructionToPrompt("AGENTS.md", content);

    expect(cut).toEqual({
      chars: 20_088,
      maxChars: 20_000,
      keptHeadChars: 16_000,
      keptTailChars: 4_000,
      cutFromChar: 16_001,
      cutToChar: 16_088,
      cutChars: 88,
    });
    // The old cut kept 14,000 + 4,000 and dropped 2,088 characters for an
    // 88-character overrun.
    expect(fitted.startsWith("h".repeat(16_000))).toBe(true);
    expect(fitted.endsWith("t".repeat(4_000))).toBe(true);
    expect(fitted).not.toContain("mmmm");
    expect(fitted).toContain("…[88 characters of AGENTS.md left out here (characters 16,001 to 16,088)");
  });

  it("describes the cut in one sentence the operator and the agent both read", () => {
    const cut = measureInstructionPromptCut("x".repeat(20_088));
    expect(describeInstructionPromptCut("AGENTS.md", cut!)).toBe(
      "AGENTS.md is 20,088 characters, over the 20,000-character limit for always-on instructions, so characters " +
        "16,001 to 16,088 (88 characters) are left out of every prompt until it is shortened.",
    );
  });

  it("measures a save the way the prompt reads the file, without surrounding whitespace", () => {
    expect(instructionPromptWarning("ALL-AGENTS.md", `\n\n${"x".repeat(20_000)}\n\n\n`)).toBeNull();
    expect(instructionPromptWarning("ALL-AGENTS.md", "x".repeat(20_001))).toContain(
      "ALL-AGENTS.md is 20,001 characters",
    );
  });
});

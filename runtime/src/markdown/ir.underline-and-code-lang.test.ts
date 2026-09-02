import { describe, expect, it } from "vitest";
import { markdownToIR } from "./ir.js";

describe("markdownToIR underline (++…++)", () => {
  it("produces an underline span and strips the delimiters when enabled", () => {
    const ir = markdownToIR("a ++under++ b", { enableUnderline: true });
    expect(ir.text).toBe("a under b");
    const underline = ir.styles.find((span) => span.style === "underline");
    expect(underline).toBeDefined();
    expect(ir.text.slice(underline!.start, underline!.end)).toBe("under");
  });

  it("does not match C++ or other right-flanking ++ runs", () => {
    const ir = markdownToIR("I love C++ and D++ a lot", { enableUnderline: true });
    expect(ir.text).toBe("I love C++ and D++ a lot");
    expect(ir.styles.some((span) => span.style === "underline")).toBe(false);
  });

  it("leaves ++ literal when underline is not enabled", () => {
    const ir = markdownToIR("a ++under++ b");
    expect(ir.text).toBe("a ++under++ b");
    expect(ir.styles.some((span) => span.style === "underline")).toBe(false);
  });
});

describe("markdownToIR code-fence language", () => {
  it("captures the fence language on the code_block span", () => {
    const ir = markdownToIR("```python\nprint(1)\n```");
    const codeBlock = ir.styles.find((span) => span.style === "code_block");
    expect(codeBlock).toBeDefined();
    expect(codeBlock!.lang).toBe("python");
  });

  it("leaves language-less fences and indented code blocks without a language", () => {
    const fence = markdownToIR("```\nplain\n```");
    expect(fence.styles.find((span) => span.style === "code_block")?.lang).toBeUndefined();

    const indented = markdownToIR("    indented code\n");
    expect(indented.styles.find((span) => span.style === "code_block")?.lang).toBeUndefined();
  });
});

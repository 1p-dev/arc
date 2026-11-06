import { describe, expect, it } from "vitest";
import { legacyArtifactsToMarkdown } from "@/components/chat-artifacts/legacy-artifacts";

// private-repo/1p/plans/panels/ ruling 28: `:::artifact` blocks are retired and the canvas
// that drew them is gone, so a reply written before shows its block inline.

describe("an old reply's artifact block", () => {
  it("shows a Markdown document as text under its title", () => {
    const text = 'Here it is.\n:::artifact{identifier="plan" type="text/markdown" title="Q3 plan"}\n# Goals\n- ship\n:::\nDone.';
    expect(legacyArtifactsToMarkdown(text)).toBe("Here it is.\n**Q3 plan**\n\n# Goals\n- ship\nDone.");
  });

  it("shows anything else as a titled code block in its language", () => {
    const text = ':::artifact{identifier="demo" type="text/html" title="Demo"}\n<p>hi</p>\n:::';
    expect(legacyArtifactsToMarkdown(text)).toBe("**Demo**\n\n```html\n<p>hi</p>\n```");
  });

  it("fences content that has backticks of its own with a longer fence", () => {
    const text = ':::artifact{identifier="a" type="text/x-python" title="Script"}\nprint("```")\n:::';
    expect(legacyArtifactsToMarkdown(text)).toBe('**Script**\n\n````python\nprint("```")\n````');
  });

  it("leaves text without a block, and a block still open mid-stream, as they are", () => {
    expect(legacyArtifactsToMarkdown("plain reply")).toBe("plain reply");
    const open = ':::artifact{identifier="a" type="text/html" title="Demo"}\n<p>hal';
    expect(legacyArtifactsToMarkdown(open)).toBe(open);
  });
});

import { describe, expect, it } from "vitest";
import {
  PROMPT_PREVIEW_MAX_CHARS,
  summarisePrompt,
  type PromptPart,
} from "./prompt-summary.js";

// What a log row needs to be recognisable: how big the prompt was, a hash that
// groups identical prompts, and a short excerpt of what was actually asked.

function parts(...rows: Array<[number, string, string]>): PromptPart[] {
  return rows.map(([message, role, text]) => ({ message, role, text }));
}

describe("summarisePrompt", () => {
  it("counts characters and messages across parts", () => {
    const summary = summarisePrompt(
      parts([0, "system", "be brief"], [1, "user", "hello"], [1, "user", " world"]),
    );

    expect(summary.chars).toBe("be brief".length + "hello".length + " world".length);
    // Two messages, three parts: the parts of one message do not double-count.
    expect(summary.messages).toBe(2);
  });

  it("hashes identical prompts to the same value and different ones apart", () => {
    const a = summarisePrompt(parts([0, "user", "what is the invoice total"]));
    const b = summarisePrompt(parts([0, "user", "what is the invoice total"]));
    const c = summarisePrompt(parts([0, "user", "what is the invoice date"]));

    expect(a.sha).toBe(b.sha);
    expect(a.sha).not.toBe(c.sha);
    expect(a.sha).toMatch(/^[0-9a-f]{16}$/);
  });

  it("distinguishes the same text sent under a different role", () => {
    const asUser = summarisePrompt(parts([0, "user", "run it"]));
    const asSystem = summarisePrompt(parts([0, "system", "run it"]));

    expect(asUser.sha).not.toBe(asSystem.sha);
  });

  it("previews the last user message, not the system prompt or the assistant", () => {
    const summary = summarisePrompt(
      parts(
        [0, "system", "you are a helpful assistant"],
        [1, "user", "first question"],
        [2, "assistant", "an answer"],
        [3, "user", "second question"],
      ),
    );

    expect(summary.preview).toBe("second question");
  });

  it("joins the parts of the previewed message and collapses whitespace", () => {
    const summary = summarisePrompt(
      parts([0, "user", "  summarise\n\n this  "], [0, "user", "invoice\tplease "]),
    );

    expect(summary.preview).toBe("summarise this invoice please");
  });

  it("caps the excerpt so one enormous prompt cannot bloat a row", () => {
    const summary = summarisePrompt(parts([0, "user", "x".repeat(5_000)]));

    expect(summary.preview).toHaveLength(PROMPT_PREVIEW_MAX_CHARS);
    // The size is still recorded honestly even though the excerpt is clipped.
    expect(summary.chars).toBe(5_000);
  });

  it("records counts and hash but no excerpt when preview is off", () => {
    const summary = summarisePrompt(parts([0, "user", "confidential request"]), {
      preview: false,
    });

    expect(summary.preview).toBeNull();
    expect(summary.chars).toBe("confidential request".length);
    expect(summary.sha).toMatch(/^[0-9a-f]{16}$/);
  });

  it("returns an empty summary for a prompt with no text", () => {
    const summary = summarisePrompt([]);

    expect(summary).toEqual({ chars: 0, messages: 0, sha: null, preview: null });
  });

  it("skips empty parts rather than counting an image-only message as text", () => {
    const summary = summarisePrompt(parts([0, "user", ""], [1, "user", "describe it"]));

    expect(summary.messages).toBe(1);
    expect(summary.preview).toBe("describe it");
  });

  it("consumes a lazy sequence, so a large prompt is never copied to be measured", () => {
    let produced = 0;
    function* lazy(): Generator<PromptPart> {
      for (let i = 0; i < 500; i++) {
        produced += 1;
        yield { message: i, role: "user", text: "chunk" };
      }
    }

    const summary = summarisePrompt(lazy());

    expect(produced).toBe(500);
    expect(summary.chars).toBe(2_500);
    expect(summary.messages).toBe(500);
  });
});

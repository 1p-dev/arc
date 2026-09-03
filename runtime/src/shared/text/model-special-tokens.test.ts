import { describe, expect, it } from "vitest";
import {
  cleanModelSpecialTokens,
  createModelSpecialTokenFilter,
  isEndOfSequenceToken,
  stripModelSpecialTokens,
} from "./model-special-tokens.js";

/**
 * The rule (#683): a token whose neighbours are backticks is quoted prose and is
 * left alone; any other special token is removed; a removed end-of-sequence
 * token ends the text.
 */
describe("cleanModelSpecialTokens", () => {
  it("removes a trailing end-of-sequence token", () => {
    const scan = cleanModelSpecialTokens("Checking that the two vault items actually landed. <|eos|>");
    expect(scan.text).toBe("Checking that the two vault items actually landed. ");
    expect(scan.ended).toBe(true);
    expect(scan.changed).toBe(true);
  });

  it("stops at an end-of-sequence token and drops the invented turn after it", () => {
    const scan = cleanModelSpecialTokens("Done.<|im_end|>\n<|im_start|>user\nAnd another thing");
    expect(scan.text).toBe("Done.");
    expect(scan.ended).toBe(true);
    expect(scan.dropped).toBe("\n<|im_start|>user\nAnd another thing");
  });

  it("strips a non-terminal token in place and keeps the text either side", () => {
    expect(stripModelSpecialTokens("<|user|>Question<|assistant|>Answer")).toBe("Question Answer");
  });

  it("recognises the full-width DeepSeek spelling as end-of-sequence", () => {
    expect(isEndOfSequenceToken("<｜end▁of▁sentence｜>")).toBe(true);
    expect(isEndOfSequenceToken("<｜begin▁of▁sentence｜>")).toBe(false);
    expect(stripModelSpecialTokens("<｜begin▁of▁sentence｜>Hello there")).toBe("Hello there");
  });

  it("leaves a backtick-quoted token exactly as written", () => {
    const text = "The `<|eos|>` token ends the sequence, and the answer is 42.";
    const scan = cleanModelSpecialTokens(text);
    expect(scan.changed).toBe(false);
    expect(scan.text).toBe(text);
    expect(stripModelSpecialTokens(text)).toBe(text);
  });

  it("does not touch ordinary angle brackets or HTML", () => {
    expect(stripModelSpecialTokens("a < b && c > d")).toBe("a < b && c > d");
    expect(stripModelSpecialTokens("<div>hello</div>")).toBe("<div>hello</div>");
    const plain = "Just a normal response.";
    expect(stripModelSpecialTokens(plain)).toBe(plain);
  });
});

function drain(deltas: string[]): { emitted: string; filter: ReturnType<typeof createModelSpecialTokenFilter> } {
  const filter = createModelSpecialTokenFilter();
  let emitted = "";
  for (const delta of deltas) {
    emitted += filter.push(delta);
  }
  emitted += filter.flush();
  return { emitted, filter };
}

describe("createModelSpecialTokenFilter", () => {
  it("never emits a token split across deltas", () => {
    const { emitted, filter } = drain(["Hello", " <", "|eos", "|>"]);
    expect(emitted).toBe("Hello ");
    expect(emitted).not.toContain("<|");
    expect(filter.ended).toBe(true);
    expect(filter.released).toBe("Hello ");
  });

  it("releases a lone angle bracket once it cannot become a token", () => {
    const { emitted, filter } = drain(["a <", "b > c"]);
    expect(emitted).toBe("a <b > c");
    expect(filter.changed).toBe(false);
  });

  it("releases an unfinished token as literal text at the end of the block", () => {
    const { emitted, filter } = drain(["ends with <|"]);
    expect(emitted).toBe("ends with <|");
    expect(filter.changed).toBe(false);
  });

  it("emits nothing after the end-of-sequence token and records what it dropped", () => {
    const filter = createModelSpecialTokenFilter();
    expect(filter.push("Hi <|eos|>")).toBe("Hi ");
    expect(filter.push("<|im_start|>user\nmore")).toBe("");
    expect(filter.ended).toBe(true);
    expect(filter.dropped).toBe("<|im_start|>user\nmore");
  });

  it("keeps a backtick-quoted token whose backtick arrived in an earlier delta", () => {
    const { emitted, filter } = drain(["Use `", "<|eos|>", "` to stop."]);
    expect(emitted).toBe("Use `<|eos|>` to stop.");
    expect(filter.changed).toBe(false);
    expect(filter.ended).toBe(false);
  });

  it("agrees with the whole-text rule for the same text", () => {
    const text = "One <|assistant|> two. <|eos|> three";
    const chunks = text.match(/[\s\S]{1,3}/g) ?? [];
    const { emitted } = drain(chunks);
    expect(emitted).toBe(cleanModelSpecialTokens(text).text);
  });
});

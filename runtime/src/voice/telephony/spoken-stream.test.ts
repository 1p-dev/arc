import { describe, expect, it } from "vitest";
import { createSpokenStreamFilter, filterSpokenText } from "./spoken-stream.js";

function drive(chunks: string[]): { out: string[]; filter: ReturnType<typeof createSpokenStreamFilter> } {
  const filter = createSpokenStreamFilter();
  const out = chunks.map((chunk) => filter.push(chunk));
  out.push(filter.finish());
  return { out, filter };
}

describe("spoken stream filter", () => {
  it("passes ordinary text through at once", () => {
    const { out, filter } = drive(["Hello, ", "how can I help?"]);
    expect(out).toEqual(["Hello, ", "how can I help?", ""]);
    expect(filter.state).toEqual({ hangup: false, spokenChars: 22 });
  });

  it("strips [hangup] and reports it, even when the tag straddles chunks", () => {
    const { out, filter } = drive(["Bye for ", "now. [hang", "up]"]);
    expect(out.join("")).toBe("Bye for now. ");
    expect(filter.state.hangup).toBe(true);
    expect(filter.state.spokenChars).toBe(13);
  });

  it("strips [speed:X] and keeps the value, and lets a bracket that is not a tag through", () => {
    const { out, filter } = drive(["Sure, [speed:", "0.9] I have slowed down. Item [1] is ready [and so is 2]."]);
    expect(out.join("")).toBe("Sure,  I have slowed down. Item [1] is ready [and so is 2].");
    expect(filter.state.speed).toBe(0.9);
    expect(filter.state.hangup).toBe(false);
  });

  it("holds a possible tag prefix at a chunk end and releases it when it turns out to be text", () => {
    const filter = createSpokenStreamFilter();
    expect(filter.push("see [h")).toBe("see ");
    expect(filter.push("ere] now")).toBe("[here] now");
    expect(filter.finish()).toBe("");
    const dangling = createSpokenStreamFilter();
    expect(dangling.push("ends with [")).toBe("ends with ");
    expect(dangling.finish()).toBe("[");
  });

  it("filters a whole reply at once for the non-streaming path", () => {
    expect(filterSpokenText("Bye for now. [hangup]")).toEqual({
      text: "Bye for now. ",
      state: { hangup: true, spokenChars: 13 },
    });
  });
});

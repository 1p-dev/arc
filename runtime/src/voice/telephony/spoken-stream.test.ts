import { describe, expect, it } from "vitest";
import { createSpokenStreamFilter, filterSpokenText } from "./spoken-stream.js";

function drive(chunks: string[]): { out: string[]; filter: ReturnType<typeof createSpokenStreamFilter> } {
  const filter = createSpokenStreamFilter();
  const out = chunks.map((chunk) => filter.push(chunk));
  out.push(filter.finish());
  return { out, filter };
}

describe("spoken stream filter: the say block", () => {
  it("speaks only the text inside [[e:say]] blocks, as it arrives, and keeps the rest for the chat", () => {
    const { out, filter } = drive([
      "[[e:say]]One moment, ",
      "let me check.[[/e:say]] Operator: I am look",
      "ing up the booking system now.",
    ]);
    expect(out).toEqual(["One moment, ", "let me check.", "", ""]);
    expect(filter.state).toMatchObject({
      hangup: false,
      spokenChars: 25,
      chatOnlyChars: " Operator: I am looking up the booking system now.".length,
      sawSayBlock: true,
    });
  });

  it("holds a marker straddling two chunks and speaks nothing of a reply without a block", () => {
    const straddled = drive(["Notes for the chat. [[e:s", "ay]]Hello there.[[/e:", "say]] more notes"]);
    expect(straddled.out.join("")).toBe("Hello there.");
    const silent = drive(["Just chat text, ", "no say block at all."]);
    expect(silent.out.join("")).toBe("");
    expect(silent.filter.state.sawSayBlock).toBe(false);
    expect(silent.filter.state.chatOnlyChars).toBe("Just chat text, no say block at all.".length);
  });

  it("closes an unclosed block at the end of the reply and speaks several blocks in turn", () => {
    const unclosed = drive(["[[e:say]]Hello, how can", " I help"]);
    expect(unclosed.out.join("")).toBe("Hello, how can I help");
    const two = drive(["[[e:say]]First.[[/e:say]] hidden [[e:say]]Second.[[/e:say]]"]);
    expect(two.out.join("")).toBe("First.Second.");
  });

  it("strips [hangup] and [speed:X] wherever they are, and lets an ordinary bracket through on its side", () => {
    const { out, filter } = drive([
      "[[e:say]]Sure, [speed:",
      "0.9] item [1] is ready. Bye. [hang",
      "up][[/e:say]] [hangup]",
    ]);
    expect(out.join("")).toBe("Sure,  item [1] is ready. Bye. ");
    expect(filter.state.hangup).toBe(true);
    expect(filter.state.speed).toBe(0.9);
    const outsideOnly = drive(["Chat note [hangup]"]);
    expect(outsideOnly.out.join("")).toBe("");
    expect(outsideOnly.filter.state.hangup).toBe(true);
    const dangling = drive(["[[e:say]]ends with ["]);
    expect(dangling.out.join("")).toBe("ends with [");
  });

  it("filters a whole reply at once for the non-streaming path", () => {
    expect(filterSpokenText("[[e:say]]Bye for now.[[/e:say]] [hangup]")).toEqual({
      text: "Bye for now.",
      state: { hangup: true, spokenChars: 12, chatOnlyChars: 1, sawSayBlock: true },
    });
  });
});

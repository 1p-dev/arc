import { describe, expect, it } from "vitest";
import { createSpokenStreamFilter, filterSpokenText, stripTelephonyPinTag } from "./spoken-stream.js";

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
    expect(dangling.out.join("")).toBe("ends with ");
  });

  it("filters a whole reply at once for the non-streaming path", () => {
    expect(filterSpokenText("[[e:say]]Bye for now.[[/e:say]] [hangup]")).toEqual({
      text: "Bye for now.",
      state: {
        hangup: true,
        pin: false,
        spokenText: "Bye for now.",
        spokenChars: 12,
        chatOnlyChars: 1,
        sawSayBlock: true,
      },
    });
  });

  it("strips [pin] from speech across chunks and records pin armed, and stripTelephonyPinTag removes it from stored replies outside code", () => {
    const streamed = drive(["[[e:say]]What is your PIN? [pi", "n][[/e:say]]"]);
    expect(streamed.out.join("")).toBe("What is your PIN? ");
    expect(streamed.filter.state.pin).toBe(true);
    expect(streamed.filter.state.hangup).toBe(false);

    const outside = filterSpokenText("[[e:say]]Please give your phone PIN.[[/e:say]] [pin]");
    expect(outside.text).toBe("Please give your phone PIN.");
    expect(outside.state.pin).toBe(true);

    expect(stripTelephonyPinTag("[[e:say]]What's your PIN?[[/e:say]] [pin]")).toBe(
      "[[e:say]]What's your PIN?[[/e:say]]",
    );
    expect(stripTelephonyPinTag("Use `[pin]` at the end of a prompt [pin]")).toBe("Use `[pin]` at the end of a prompt");
    expect(stripTelephonyPinTag("```\n[pin]\n```\nAsk now. [pin]")).toBe("```\n[pin]\n```\nAsk now.");
  });
});

describe("spoken stream filter: the line's flush token", () => {
  // mai, 2026-09-04 00:28: the opener reached the provider before the tool
  // ran and was still heard with the answer, because the provider speaks
  // sentences of a minimum length; the token after a closed block is the
  // provider's own "speak it now", on the wire and never in the spoken record.
  it("follows each closed block that spoke something, on the wire and never in the spoken record", () => {
    const filter = createSpokenStreamFilter({ flushToken: "<flush />" });
    expect(filter.push("[[e:say]]Let me have a look, one second.[[/e:")).toBe("Let me have a look, one second.");
    expect(filter.push("say]]\n\nLooking that up.\n\n")).toBe("<flush />");
    expect(filter.push("[[e:say]]Here it is.[[/e:say]] [hangup]")).toBe("Here it is.<flush />");
    expect(filter.finish()).toBe("");
    expect(filter.state).toMatchObject({
      hangup: true,
      spokenText: "Let me have a look, one second.Here it is.",
      spokenChars: 42,
      sawSayBlock: true,
    });
  });

  it("adds nothing for an empty block, an unclosed block, or a line without a token", () => {
    const empty = createSpokenStreamFilter({ flushToken: "<flush />" });
    expect(empty.push("[[e:say]][[/e:say]] note [[e:say]]Hi.")).toBe("Hi.");
    expect(empty.finish()).toBe("");
    expect(empty.state.spokenText).toBe("Hi.");
    const blank = createSpokenStreamFilter({ flushToken: "  " });
    expect(blank.push("[[e:say]]Hi.[[/e:say]]")).toBe("Hi.");
    expect(filterSpokenText("[[e:say]]Hi.[[/e:say]]").text).toBe("Hi.");
    expect(filterSpokenText("[[e:say]]Hi.[[/e:say]]", { flushToken: "<flush />" })).toMatchObject({
      text: "Hi.<flush />",
      state: { spokenText: "Hi.", spokenChars: 3 },
    });
  });
});

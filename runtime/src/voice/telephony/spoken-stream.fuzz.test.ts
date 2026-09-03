import { describe, expect, it } from "vitest";
import { createSpokenStreamFilter, filterSpokenText } from "./spoken-stream.js";

/**
 * The provider speaks what we forward, chunk by chunk, so the forwarded text
 * must equal the say-block text exactly once however the model's deltas fall:
 * inside words, at "[" and "[[", across the open and close markers, and with
 * a reply that ends exactly at the close marker. mai, 2026-09-03: a first
 * reply lost words mid-sentence and a last reply was heard twice.
 */

const REPLIES: Array<{ reply: string; spoken: string; hangup?: boolean }> = [
  {
    reply: "[[e:say]]Hi, you're through to Mai. What can I do for you?[[/e:say]]",
    spoken: "Hi, you're through to Mai. What can I do for you?",
  },
  { reply: "[[e:say]]Anything else I can help with?[[/e:say]]", spoken: "Anything else I can help with?" },
  { reply: "[[e:say]]Goodbye.[[/e:say]] [hangup]", spoken: "Goodbye.", hangup: true },
  { reply: "[[e:say]]Bye now.[[/e:say]]\n\nCall ended [hangup]", spoken: "Bye now.", hangup: true },
  { reply: "Note for the operator.\n\n[[e:say]]One [two] three.[[/e:say]] shown", spoken: "One [two] three." },
  { reply: "[[e:say]]First.[[/e:say]] chat only [[e:say]]Second.[[/e:say]]", spoken: "First.Second." },
  { reply: "[[e:say]][speed:1.2]Quick one.[[/e:say]]", spoken: "Quick one." },
  { reply: "[[e:say]]Unclosed block at the end", spoken: "Unclosed block at the end" },
  { reply: "No say block at all [hangup]", spoken: "", hangup: true },
  { reply: "[[e:say]]Brackets [ and [[ inside [[/e:say]]", spoken: "Brackets [ and [[ inside " },
];

function splitAt(text: string, cuts: number[]): string[] {
  const parts: string[] = [];
  let last = 0;
  for (const cut of cuts) {
    parts.push(text.slice(last, cut));
    last = cut;
  }
  parts.push(text.slice(last));
  return parts.filter((part) => part.length > 0);
}

function forwarded(chunks: string[]) {
  const filter = createSpokenStreamFilter();
  let out = "";
  for (const chunk of chunks) {
    out += filter.push(chunk);
  }
  out += filter.finish();
  return { out, state: filter.state };
}

describe("spoken stream filter: every split of every reply forwards the say text exactly once", () => {
  for (const { reply, spoken, hangup } of REPLIES) {
    it(`whole: ${JSON.stringify(reply)}`, () => {
      const whole = filterSpokenText(reply);
      expect(whole.text).toBe(spoken);
      expect(whole.state.hangup).toBe(Boolean(hangup));
    });

    it(`every single cut: ${JSON.stringify(reply)}`, () => {
      for (let cut = 1; cut < reply.length; cut += 1) {
        const { out, state } = forwarded(splitAt(reply, [cut]));
        expect(out, `cut at ${cut}`).toBe(spoken);
        expect(state.hangup, `hangup at cut ${cut}`).toBe(Boolean(hangup));
      }
    });

    it(`every pair of cuts: ${JSON.stringify(reply)}`, () => {
      for (let first = 1; first < reply.length; first += 1) {
        for (let second = first + 1; second < reply.length; second += 1) {
          const { out } = forwarded(splitAt(reply, [first, second]));
          expect(out, `cuts at ${first},${second}`).toBe(spoken);
        }
      }
    });

    it(`one character at a time: ${JSON.stringify(reply)}`, () => {
      const { out, state } = forwarded(reply.split(""));
      expect(out).toBe(spoken);
      expect(state.hangup).toBe(Boolean(hangup));
    });
  }

  it("a reply that ends exactly at the close marker leaves nothing for finish()", () => {
    const filter = createSpokenStreamFilter();
    const out = filter.push("[[e:say]]All of it.") + filter.push("[[/e:say]]");
    expect(out).toBe("All of it.");
    expect(filter.finish()).toBe("");
    expect(filter.finish()).toBe("");
  });

  it("finish() after finish() never repeats the tail", () => {
    const filter = createSpokenStreamFilter();
    const out = filter.push("[[e:say]]Anything else I can help with?");
    expect(out + filter.finish() + filter.finish()).toBe("Anything else I can help with?");
  });
});

describe("spoken stream filter: the opener is forwarded before the answer exists", () => {
  it("forwards the first say block the moment it closes, before the second block's text arrives", () => {
    const filter = createSpokenStreamFilter();
    const opener = filter.push("[[e:say]]Good question, give me a second.[[/e:say]]");
    expect(opener).toBe("Good question, give me a second.");
    // Whatever follows the opener (chat-only notes, a tool call's silence, the
    // second block opening) adds nothing to what was already forwarded.
    expect(filter.push("\n\nLooking that up.\n\n[[e:say]]")).toBe("");
    expect(filter.push("The answer is forty-two.[[/e:say]]")).toBe("The answer is forty-two.");
    expect(filter.finish()).toBe("");
    expect(filter.state.spokenChars).toBe("Good question, give me a second.The answer is forty-two.".length);
  });

  it("forwards the opener's words as they stream, not only at the block's close", () => {
    const filter = createSpokenStreamFilter();
    expect(filter.push("[[e:say]]Good question,")).toBe("Good question,");
    expect(filter.push(" give me a second.")).toBe(" give me a second.");
    expect(filter.push("[[/e:say]]")).toBe("");
  });
});

describe("spoken stream filter: the flush token lands after each closed block at every split", () => {
  const FLUSHED: Array<{ reply: string; wire: string }> = [
    {
      reply: "[[e:say]]Let me have a look, one second.[[/e:say]]\n\n[[e:say]]Here it is.[[/e:say]]",
      wire: "Let me have a look, one second.<flush />Here it is.<flush />",
    },
    { reply: "[[e:say]]Goodbye.[[/e:say]] [hangup]", wire: "Goodbye.<flush />" },
    { reply: "[[e:say]]Unclosed block at the end", wire: "Unclosed block at the end" },
    { reply: "Note.\n\n[[e:say]]One [two] three.[[/e:say]] shown", wire: "One [two] three.<flush />" },
    { reply: "[[e:say]][[/e:say]] nothing said [[e:say]]Then this.[[/e:say]]", wire: "Then this.<flush />" },
  ];
  for (const { reply, wire } of FLUSHED) {
    it(`every single cut: ${JSON.stringify(reply)}`, () => {
      for (let cut = 1; cut < reply.length; cut += 1) {
        const filter = createSpokenStreamFilter({ flushToken: "<flush />" });
        let out = "";
        for (const chunk of splitAt(reply, [cut])) {
          out += filter.push(chunk);
        }
        out += filter.finish();
        expect(out, `cut at ${cut}`).toBe(wire);
        expect(filter.state.spokenText, `spoken at cut ${cut}`).toBe(wire.replaceAll("<flush />", ""));
      }
    });
  }
});

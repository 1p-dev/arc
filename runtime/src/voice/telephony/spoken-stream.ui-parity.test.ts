// The say tag has three readers with no import path between them: the voice-bot's
// SayFilterProcessor (Python), the chat UI's `parseSayBlocks`
// (ui/src/components/assistant-ui/thread/parsing.ts) and this folder's telephony
// filter. A model that writes `[e:say]` for `[[e:say]]` (Haiku 5.5 did, on a call)
// must be voiced and shown as a voice quote by all three, or the reply is dropped
// on one and printed raw on another. One table, services/voice-bot/tests/
// say_tag_cases.json, runs through the two TypeScript readers here and through the
// voice-bot's own pytest (test_say_tag_cases.py). The UI's `stripSayTags` reads the
// same rule for text that is shown rather than voiced (the copy button, the chat
// list preview), checked against each case's `shown` text.
//
// Shaped after progress-notes.ui-parity.test.ts, including the computed path: the
// runtime's type-check must not follow an import out of the package (TS6059).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createSpokenStreamFilter } from "./spoken-stream.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..", "..");

type Case = { name: string; chunks: string[]; spoken: string; sawSay: boolean; shown?: string };
type UiParsing = {
  parseSayBlocks: (text: string) => { parts: { type: "text" | "say"; content: string }[]; hasSay: boolean };
  stripSayTags: (text: string) => string;
};

const cases = (
  JSON.parse(fs.readFileSync(path.join(repoRoot, "services", "voice-bot", "tests", "say_tag_cases.json"), "utf8")) as {
    cases: Case[];
  }
).cases;

let ui: UiParsing;

beforeAll(async () => {
  const parsing = path.join(repoRoot, "ui", "src", "components", "assistant-ui", "thread", "parsing.ts");
  ui = (await import(/* @vite-ignore */ parsing)) as UiParsing;
});

function telephony(chunks: string[]): { spoken: string; sawSay: boolean } {
  const filter = createSpokenStreamFilter();
  let spoken = "";
  for (const chunk of chunks) {
    spoken += filter.push(chunk);
  }
  spoken += filter.finish();
  return { spoken, sawSay: filter.state.sawSayBlock };
}

function chatUi(text: string): { spoken: string; sawSay: boolean } {
  const { parts, hasSay } = ui.parseSayBlocks(text);
  const spoken = parts
    .filter((part) => part.type === "say")
    .map((part) => part.content)
    .join("");
  return { spoken, sawSay: hasSay };
}

describe("the say tag, one table for every reader", () => {
  it("has the cases the incident needs", () => {
    const names = cases.map((c) => c.name).join("|");
    expect(names).toMatch(/double/);
    expect(names).toMatch(/single/);
    expect(names).toMatch(/mixed/);
    expect(names).toMatch(/split across chunks/);
    expect(names).toMatch(/no say block/);
    expect(names).toMatch(/ordinary brackets/);
    expect(names).toMatch(/inline code/);
    expect(names).toMatch(/fenced block/);
    expect(names).toMatch(/real block after a code span/);
    expect(names).toMatch(/tilde fence/);
    expect(names).toMatch(/cut off/);
  });

  for (const c of cases) {
    it(`telephony filter: ${c.name}`, () => {
      expect(telephony(c.chunks)).toEqual({ spoken: c.spoken, sawSay: c.sawSay });
    });

    it(`telephony filter, split at every position: ${c.name}`, () => {
      const joined = c.chunks.join("");
      for (let cut = 0; cut <= joined.length; cut++) {
        expect(telephony([joined.slice(0, cut), joined.slice(cut)]), `cut ${cut}`).toEqual({
          spoken: c.spoken,
          sawSay: c.sawSay,
        });
      }
    });

    it(`telephony filter, one character at a time: ${c.name}`, () => {
      expect(telephony(c.chunks.join("").split(""))).toEqual({ spoken: c.spoken, sawSay: c.sawSay });
    });

    it(`chat UI parseSayBlocks: ${c.name}`, () => {
      expect(chatUi(c.chunks.join(""))).toEqual({ spoken: c.spoken, sawSay: c.sawSay });
    });

    if (c.shown !== undefined) {
      it(`chat UI shows what the reply says, a cut-off tag dropped: ${c.name}`, () => {
        const joined = c.chunks.join("");
        const { parts } = ui.parseSayBlocks(joined);
        expect(parts.map((part) => part.content).join("")).toBe(c.shown);
        expect(ui.stripSayTags(joined)).toBe(c.shown);
      });
    }
  }
});

/**
 * The take-on card (rule 2 of D-1127), shared by a harness send (A-1127-14 (b)) and a device call ((c)): the operator's
 * answer as yes, no or no answer in time, one card per session at a time, and outside text shown whole on it.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  CARD_QUOTE_MAX_CHARS,
  CardQuotes,
  clearTakeOnCardsForTest,
  raiseTakeOnApprovalCard,
  takeOnCardWaiting,
  visibleOnCard,
} from "./take-on-card.js";

const turn = { sessionKey: "agent:main:main" };

afterEach(() => {
  clearTakeOnCardsForTest();
});

describe("a take-on card", () => {
  it("gives the operator's yes, no, or no answer in time, and a card that cannot be raised as a no", async () => {
    expect(await raiseTakeOnApprovalCard({ line: "x", turn }, { askOperator: async () => true })).toBe("yes");
    expect(await raiseTakeOnApprovalCard({ line: "x", turn }, { askOperator: async () => false })).toBe("no");
    expect(await raiseTakeOnApprovalCard({ line: "x", turn }, { askOperator: async () => null })).toBe("expired");
    expect(
      await raiseTakeOnApprovalCard(
        { line: "x", turn },
        {
          askOperator: async () => {
            throw new Error("gateway down");
          },
        },
      ),
    ).toBe("no");
  });

  it("waits one at a time per session: a second is busy while the first waits, and free once it is answered", async () => {
    let settle: (answer: boolean) => void = () => undefined;
    const first = raiseTakeOnApprovalCard(
      { line: "x", turn },
      { askOperator: () => new Promise<boolean>((resolve) => (settle = resolve)) },
    );
    // Held before the first wait, so a caller that does not await still holds the place.
    expect(takeOnCardWaiting("agent:main:main")).toBe(true);
    expect(await raiseTakeOnApprovalCard({ line: "y", turn }, { askOperator: async () => true })).toBe("busy");
    // Another session is not held up.
    expect(
      await raiseTakeOnApprovalCard(
        { line: "z", turn: { sessionKey: "agent:main:other" } },
        { askOperator: async () => true },
      ),
    ).toBe("yes");

    settle(false);
    expect(await first).toBe("no");
    expect(takeOnCardWaiting("agent:main:main")).toBe(false);
  });

  it("raises nothing for a turn with no session", async () => {
    let asked = false;
    const answer = await raiseTakeOnApprovalCard(
      { line: "x", turn: {} },
      {
        askOperator: async () => {
          asked = true;
          return true;
        },
      },
    );
    expect([answer, asked]).toEqual(["no", false]);
  });
});

describe("outside text on the card", () => {
  it("shows every line break, tab, backslash and hidden character as a plain ASCII escape", () => {
    const hidden = (code: number) => String.fromCodePoint(code);
    expect(visibleOnCard(`a\nb\r\nc\td${hidden(0x202e)}e${hidden(0x3164)}`)).toBe("a\\nb\\nc\\td\\u{202E}e\\u{3164}");
    // A backslash typed is doubled, so a typed "\\n" never reads as a line break.
    expect(visibleOnCard("C:\\new\\n")).toBe("C:\\\\new\\\\n");
  });

  it("quotes a short value whole and names a long one, shown in full after the sentence", () => {
    const q = new CardQuotes();
    const long = "x".repeat(CARD_QUOTE_MAX_CHARS + 1);
    expect(q.quote("short", "brief")).toBe("short");
    expect(q.quote(long, "brief")).toBe("(long brief: see details)");
    expect(q.quote("  ", "reason")).toBe("(no reason given)");
    expect(q.line("Sentence")).toBe(`Sentence. Details: brief: ${long}`);
    expect(new CardQuotes().line("Sentence")).toBe("Sentence");
  });
});

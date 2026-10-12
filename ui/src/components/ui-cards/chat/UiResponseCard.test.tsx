/** @vitest-environment jsdom */
// The answer bubble a card press leaves in the chat, the demo's one-line chip:
// the marker never shows, the line leads with the card's own button label and
// reads a choice by its option's title and a text field by its label when the
// page has the card's record, a dismiss and a reopen have their own words and
// glyph, the title is read to a screen reader, and a later reopen or revision
// dims the answer and marks it "changed".
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { ensureCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { answerVerdict, describeUiResponse, UiResponseCard } from "./UiResponseCard";
import { parseUiResponseEntry } from "./uiResponseEntry";

const aui = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = { thread: { messages: [] as Array<Record<string, unknown>>, isRunning: false } };
  return {
    state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(messages: Array<Record<string, unknown>>) {
      state.thread = { ...state.thread, messages };
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: typeof aui.state) => unknown) => useSyncExternalStore(aui.subscribe, () => selector(aui.state)),
}));

const ID = "ui_abcdefghijklmnopqrst";
const marker = (body: Record<string, unknown>) => `<!-- ui_response:${ID} ${JSON.stringify(body)} -->`;

const record: CardRecord = {
  version: A2UI_VERSION,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  uiId: ID,
  sessionKey: "agent:main:aa:test",
  projectId: null,
  title: "Which hotel?",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["choices", "name", "ok"] },
      { id: "choices", component: "ChoiceCards", options: { path: "/options" }, value: { path: "/selection" }, chooseLabel: { path: "/chooseLabel" }, action: { event: { name: "choose" } } },
      { id: "name", component: "TextField", label: "Your name", value: { path: "/answers/name" } },
      { id: "ok", component: "Button", child: "okLabel", action: { event: { name: "confirm" } } },
      { id: "okLabel", component: "Text", text: "Book it" },
    ],
  },
  data: { options: [{ value: "opt-0", title: "Harbour House" }, { value: "opt-1", title: "The Old Mill" }], chooseLabel: "Shortlist", answers: { name: "" } },
  finalActions: ["choose", "confirm"],
  wait: true,
  round: 1,
  revision: 1,
  state: "answered",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-08T00:00:00.000Z",
  updatedAt: "2026-10-08T00:00:00.000Z",
  answeredEntryId: "e1",
};

const gateway = { request: vi.fn(async () => ({ ok: true, payload: { card: record } })) };

const chooseText = `Which hotel?: choose\nselection: opt-0, opt-1\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: ["opt-0", "opt-1"], "answers/name": "Ada" } })}`;

beforeEach(() => {
  resetCardRecordsForTest();
  aui.set([]);
});
afterEach(cleanup);

describe("describing a press", () => {
  it("falls back to the keys and values the runtime wrote when the page has no record", () => {
    const entry = parseUiResponseEntry(chooseText)!;
    expect(describeUiResponse(entry, null)).toEqual({ title: "Which hotel?", text: "Selection: opt-0, opt-1 · Name: Ada", kind: "answer" });
    expect(describeUiResponse(parseUiResponseEntry(`T: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: {} })}`)!, null).text).toBe("Confirmed");
  });

  it("leads with the card's own button label, then the option titles and the field labels, on one line", () => {
    const entry = parseUiResponseEntry(chooseText)!;
    expect(describeUiResponse(entry, record)).toEqual({ title: "Which hotel?", text: "Shortlist · Harbour House, The Old Mill · Your name: Ada", kind: "answer" });
    const confirm = parseUiResponseEntry(`Which hotel?: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: { "answers/name": "Ada" } })}`)!;
    expect(describeUiResponse(confirm, record).text).toBe("Book it · Your name: Ada");
  });

  it("reads a deck's marks as the counts the deck showed, never a card and a word for each (DECISIONS 88)", () => {
    const done = parseUiResponseEntry(`Spanish: food words: done\n\n${marker({ action: "done", round: 1, revision: 1, values: { marks: { manzana: "knew", pan: "not-yet", queso: "knew" } } })}`)!;
    expect(describeUiResponse(done, null).text).toBe("Knew 2 · Not yet 1");
    // A record of anything else stays as it was written.
    const other = parseUiResponseEntry(`T: save\n\n${marker({ action: "save", round: 1, revision: 1, values: { headers: { host: "knew" , port: "8080" } } })}`)!;
    expect(describeUiResponse(other, null).text).toBe("Headers: host: knew, port: 8080");
  });

  it("leaves a field left empty out of the line", () => {
    const empty = parseUiResponseEntry(`T: submit\n\n${marker({ action: "submit", round: 1, revision: 1, values: { "answers/name": "", picks: [], note: null } })}`)!;
    expect(describeUiResponse(empty, null).text).toBe("Confirmed");
    const some = parseUiResponseEntry(`T: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: { "answers/name": "", selection: "opt-1" } })}`)!;
    expect(describeUiResponse(some, record).text).toBe("Book it · The Old Mill");
  });

  it("has its own words for a dismiss and a reopen, never the action name", () => {
    expect(describeUiResponse(parseUiResponseEntry(`T: dismiss\n\n${marker({ action: "dismiss", round: 1, revision: 1, values: {} })}`)!, record)).toMatchObject({ text: "Dismissed", kind: "dismissed" });
    expect(describeUiResponse(parseUiResponseEntry(`T: reopen\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`)!, record)).toMatchObject({
      text: "Changed the answer",
      kind: "withdrawn",
    });
  });

  // Live check 2026-10-12: Start over after Done showed in the transcript as "Changed the answer". Its reopen is the one
  // that carries values, the deck's marks cleared (DECISIONS 93), so the row says what the person did, from the row alone.
  it("names the row a press came from, by its context (live check 2026-10-12, fault 2)", () => {
    const kettles: CardRecord = {
      ...record,
      title: "Four kettles",
      spec: { components: [{ id: "pick", component: "Button", label: "Shortlist", action: { event: { name: "shortlist", context: { product: { path: "name" } } } } }] },
      data: {},
    };
    const pressed = parseUiResponseEntry(`Four kettles: shortlist\nproduct: Smeg KLF03\n\n${marker({ action: "shortlist", round: 1, revision: 1, values: {}, context: { product: "Smeg KLF03" } })}`)!;
    expect(describeUiResponse(pressed, kettles).text).toBe("Shortlist · Smeg KLF03");
    expect(describeUiResponse(pressed, null).text).toBe("Smeg KLF03");
  });

  it("says Started over for a deck's Start over, the reopen that clears its marks", () => {
    const startOver = parseUiResponseEntry(`Spanish: food words: reopen\nmarks: {}\n\n${marker({ action: "reopen", round: 1, revision: 1, values: { marks: {} } })}`)!;
    expect(describeUiResponse(startOver, null)).toEqual({ title: "Spanish: food words", text: "Started over", kind: "withdrawn" });
    expect(describeUiResponse(startOver, record)).toMatchObject({ text: "Started over", kind: "withdrawn" });
  });
});

describe("the answer bubble", () => {
  it("never shows the marker, fills in the card's words once the page holds the record, and dims a superseded answer with the demo's changed mark", async () => {
    const entry = parseUiResponseEntry(chooseText)!;
    aui.set([{ id: "m1", role: "user", content: chooseText }]);
    render(<UiResponseCard entry={entry} messageId="m1" />);
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble.textContent).not.toContain("ui_response");
    expect(bubble.textContent).not.toContain("<!--");
    expect(screen.getByText("Selection: opt-0, opt-1 · Name: Ada")).toBeInTheDocument();
    // One line: a tick, the words, and the title for a screen reader only.
    expect(bubble.querySelector(".uc-response-tick")).toHaveAttribute("aria-hidden", "true");
    expect(bubble.querySelector(".uc-response-tick svg")).not.toBeNull();
    expect(screen.getByText("Which hotel?:")).toHaveClass("sr-only");
    expect(bubble).toHaveAttribute("data-kind", "answer");

    ensureCardRecord(gateway, ID, "agent:main:aa:test");
    await waitFor(() => expect(screen.getByText("Shortlist · Harbour House, The Old Mill · Your name: Ada")).toBeInTheDocument());
    expect(bubble).toHaveAttribute("data-superseded", "false");
    expect(screen.queryByText("changed")).toBeNull();
    // A historic answer is not a live region: the chat may mount many together.
    expect(bubble.querySelector('[role="status"]')).toBeNull();

    act(() => {
      aui.set([
        { id: "m1", role: "user", content: chooseText },
        { id: "m2", role: "user", content: `x\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}` },
      ]);
    });
    expect(bubble).toHaveAttribute("data-superseded", "true");
    expect(screen.getByText("changed")).toHaveClass("uc-response-was");
    // The words stay: the answer is dimmed and marked, not replaced.
    expect(screen.getByText("Shortlist · Harbour House, The Old Mill · Your name: Ada")).toBeInTheDocument();
  });

  it("never marks the reopen row itself as changed, only the answer it withdrew", () => {
    const answer = `Which hotel?: choose\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: "opt-0" } })}`;
    const reopen = `Which hotel?: reopen\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`;
    const again = `Which hotel?: choose\n\n${marker({ action: "choose", round: 2, revision: 2, values: { selection: "opt-1" } })}`;
    aui.set([
      { id: "m1", role: "user", content: answer },
      { id: "m2", role: "user", content: reopen },
      { id: "m3", role: "user", content: again },
    ]);
    render(
      <>
        <UiResponseCard entry={parseUiResponseEntry(answer)!} messageId="m1" />
        <UiResponseCard entry={parseUiResponseEntry(reopen)!} messageId="m2" />
        <UiResponseCard entry={parseUiResponseEntry(again)!} messageId="m3" />
      </>,
    );
    const bubbles = [...document.querySelectorAll('[data-ui-cards="response"]')];
    expect(bubbles.map((b) => b.getAttribute("data-superseded"))).toEqual(["true", "false", "false"]);
    expect(screen.getAllByText("changed")).toHaveLength(1);
  });

  it("draws a reopen and a dismiss with their own glyph and words", () => {
    const reopen = parseUiResponseEntry(`Which hotel?: reopen\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`)!;
    render(<UiResponseCard entry={reopen} />);
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble).toHaveAttribute("data-kind", "withdrawn");
    expect(screen.getByText("Changed the answer")).toBeInTheDocument();
    expect(bubble.querySelector(".uc-response-tick svg.lucide-rotate-ccw")).not.toBeNull();
    cleanup();
    const dismiss = parseUiResponseEntry(`Which hotel?: dismiss\n\n${marker({ action: "dismiss", round: 1, revision: 1, values: {} })}`)!;
    render(<UiResponseCard entry={dismiss} />);
    expect(document.querySelector('[data-ui-cards="response"]')).toHaveAttribute("data-kind", "dismissed");
    expect(screen.getByText("Dismissed")).toBeInTheDocument();
    expect(document.querySelector(".uc-response-tick svg.lucide-x")).not.toBeNull();
  });
});

describe("the answer to a question whose answer is shown (live check 2026-10-12, fault 5)", () => {
  // The Thames quiz's second question as mai stored it: a pick at /pick, the reveal bound to /reveal.
  const QUIZ_ID = "ui_rprnmu627f4epnwhb4o7";
  const quiz: CardRecord = {
    ...record,
    uiId: QUIZ_ID,
    title: "Question 2 of 5",
    spec: {
      components: [
        { id: "root", component: "Column", children: ["question", "choices"] },
        { id: "question", component: "Text", text: { path: "/question" }, variant: "h4" },
        {
          id: "choices",
          component: "ChoiceCards",
          label: { path: "/question" },
          options: { path: "/options" },
          value: { path: "/pick" },
          reveal: { path: "/reveal" },
          variant: "mutuallyExclusive",
          columns: 1,
          autoSubmit: true,
          action: { event: { name: "answer" } },
        },
      ],
    },
    data: {
      question: "How many of its ten steel gates are large rising sector gates?",
      options: [
        { value: "2", title: "Two" },
        { value: "4", title: "Four" },
        { value: "6", title: "Six" },
      ],
      reveal: { answer: "4", note: "Four of the ten steel gates are the large rising sector gates, not six." },
      pick: "6",
    },
    finalActions: ["answer"],
  };
  const quizGateway = { request: vi.fn(async () => ({ ok: true, payload: { card: quiz } })) };
  const pressed = (pick: string) =>
    parseUiResponseEntry(`Question 2 of 5: answer\npick: ${pick}\n\n<!-- ui_response:${QUIZ_ID} ${JSON.stringify({ action: "answer", round: 1, revision: 1, values: { pick } })} -->`)!;

  it("takes right or wrong from the reveal, never a tick for every pick", () => {
    expect(answerVerdict(pressed("6"), quiz)).toBe("wrong");
    expect(answerVerdict(pressed("4"), quiz)).toBe("right");
    // A card with no reveal, a reopen of the question, or no record yet: no verdict, the general glyphs.
    expect(answerVerdict(pressed("4"), null)).toBeNull();
    expect(answerVerdict(parseUiResponseEntry(chooseText)!, record)).toBeNull();
    const reopen = parseUiResponseEntry(`Question 2 of 5: reopen\n\n<!-- ui_response:${QUIZ_ID} ${JSON.stringify({ action: "reopen", round: 1, revision: 1, values: {} })} -->`)!;
    expect(answerVerdict(reopen, quiz)).toBeNull();
    // The words stay the bubble's own.
    expect(describeUiResponse(pressed("6"), quiz).text).toBe("How many of its ten steel gates are large rising sector gates? · Six");
  });

  it("draws a wrong pick with the reveal's cross in its red and a right one with its green tick", async () => {
    render(
      <>
        <UiResponseCard entry={pressed("6")} />
        <UiResponseCard entry={pressed("4")} />
      </>,
    );
    ensureCardRecord(quizGateway, QUIZ_ID, "agent:main:aa:test");
    const [wrong, right] = [...document.querySelectorAll<HTMLElement>('[data-ui-cards="response"]')];
    await waitFor(() => expect(wrong).toHaveAttribute("data-verdict", "wrong"));
    expect(wrong.querySelector(".uc-response-tick svg.lucide-x")).not.toBeNull();
    expect(wrong.querySelector(".uc-response-tick svg.lucide-check")).toBeNull();
    expect(wrong).toHaveTextContent(/not right/);
    expect(right).toHaveAttribute("data-verdict", "right");
    expect(right.querySelector(".uc-response-tick svg.lucide-check")).not.toBeNull();
  });
});

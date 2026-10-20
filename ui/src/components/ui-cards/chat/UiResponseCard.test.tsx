/** @vitest-environment jsdom */
// The answer bubble a card press leaves in the chat. One answer is the demo's
// one-line chip: the marker never shows, the line leads with the card's own
// button label and reads a choice by its option's title and a text field by its
// label when the page has the card's record, a dismiss and a reopen have their
// own words and glyph, the title is read to a screen reader, and a later reopen
// or revision dims the answer and marks it "changed". Two or more answers are a
// receipt: the title, then a line per field under its short label.
import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import UiSurface from "../UiSurface";
import { ensureCardRecord, resetCardRecordsForTest } from "./cardRecords";
import { answerVerdict, describeUiResponse } from "./answerSummary";
import { UiResponseCard } from "./UiResponseCard";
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

/** A thread row as the converter hands on the runtime's answer row: its text and the press stamp lifted from it. */
const stampedRow = (id: string, content: string) => {
  const entry = parseUiResponseEntry(content)!;
  return { id, role: "user", content, metadata: { custom: { uiResponse: { uiId: entry.uiId, action: entry.action, round: entry.round, revision: entry.revision } } } };
};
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
/** The same pick on its own: one answer, the one-line chip. */
const pickText = `Which hotel?: choose\nselection: opt-0, opt-1\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: ["opt-0", "opt-1"] } })}`;

beforeEach(() => {
  resetCardRecordsForTest();
  aui.set([]);
});
afterEach(cleanup);

describe("describing a press", () => {
  it("falls back to the keys and values the runtime wrote when the page has no record", () => {
    expect(describeUiResponse(parseUiResponseEntry(pickText)!, null)).toMatchObject({ title: "Which hotel?", text: "Selection: opt-0, opt-1", kind: "answer", layout: "line" });
    // Two answers are a receipt before the record arrives too, so the row keeps its shape when it does.
    expect(describeUiResponse(parseUiResponseEntry(chooseText)!, null)).toMatchObject({ layout: "receipt", text: "Which hotel?\nSelection: opt-0, opt-1\nName: Ada" });
    expect(describeUiResponse(parseUiResponseEntry(`T: confirm\n\n${marker({ action: "confirm", round: 1, revision: 1, values: {} })}`)!, null).text).toBe("Confirmed");
  });

  it("leads with the card's own button label, then the option titles and the field labels", () => {
    expect(describeUiResponse(parseUiResponseEntry(pickText)!, record).text).toBe("Shortlist · Harbour House, The Old Mill");
    // The card has two answers (choose and confirm), so the receipt names the one pressed under its title.
    expect(describeUiResponse(parseUiResponseEntry(chooseText)!, record)).toMatchObject({
      title: "Which hotel?",
      lead: "Shortlist",
      layout: "receipt",
      rows: [{ value: "Harbour House, The Old Mill", pick: true }, { label: "Your name", value: "Ada" }],
    });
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
    expect(describeUiResponse(startOver, null)).toMatchObject({ title: "Spanish: food words", text: "Started over", kind: "withdrawn", layout: "line" });
    expect(describeUiResponse(startOver, record)).toMatchObject({ text: "Started over", kind: "withdrawn" });
  });
});

describe("the answer bubble", () => {
  it("never shows the marker, fills in the card's words once the page holds the record, and dims a superseded answer with the demo's changed mark", async () => {
    const entry = parseUiResponseEntry(pickText)!;
    aui.set([{ id: "m1", role: "user", content: pickText }]);
    render(<UiResponseCard entry={entry} messageId="m1" />);
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble.textContent).not.toContain("ui_response");
    expect(bubble.textContent).not.toContain("<!--");
    expect(screen.getByText("Selection: opt-0, opt-1")).toBeInTheDocument();
    // One line: a tick, the words, and the title for a screen reader only.
    expect(bubble.querySelector(".uc-response-tick")).toHaveAttribute("aria-hidden", "true");
    expect(bubble.querySelector(".uc-response-tick svg")).not.toBeNull();
    expect(screen.getByText("Which hotel?:")).toHaveClass("sr-only");
    expect(bubble).toHaveAttribute("data-kind", "answer");

    ensureCardRecord(gateway, ID, "agent:main:aa:test");
    await waitFor(() => expect(screen.getByText("Shortlist · Harbour House, The Old Mill")).toBeInTheDocument());
    expect(bubble).toHaveAttribute("data-superseded", "false");
    expect(screen.queryByText("changed")).toBeNull();
    // A historic answer is not a live region: the chat may mount many together.
    expect(bubble.querySelector('[role="status"]')).toBeNull();

    act(() => {
      aui.set([
        stampedRow("m1", pickText),
        stampedRow("m2", `x\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`),
      ]);
    });
    expect(bubble).toHaveAttribute("data-superseded", "true");
    expect(screen.getByText("changed")).toHaveClass("uc-response-was");
    // The words stay: the answer is dimmed and marked, not replaced.
    expect(screen.getByText("Shortlist · Harbour House, The Old Mill")).toBeInTheDocument();
  });

  it("never marks the reopen row itself as changed, only the answer it withdrew", () => {
    const answer = `Which hotel?: choose\n\n${marker({ action: "choose", round: 1, revision: 1, values: { selection: "opt-0" } })}`;
    const reopen = `Which hotel?: reopen\n\n${marker({ action: "reopen", round: 1, revision: 1, values: {} })}`;
    const again = `Which hotel?: choose\n\n${marker({ action: "choose", round: 2, revision: 2, values: { selection: "opt-1" } })}`;
    aui.set([stampedRow("m1", answer), stampedRow("m2", reopen), stampedRow("m3", again)]);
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

// Operator, 2026-10-20: a two-field "Save to Vault" form came back as one line, "Save to Vault · Application ID (from
// the Sample Banking control panel): 5e1f0a2b-... · Private key: open the .pem file in a text editor and paste all of
// it, including the BEGIN and END lines: secret". The agent had written each field's help into its label.
describe("a press with several answers: the receipt", () => {
  const FORM_ID = "ui_samplebankingformqqq";
  const APP_ID = "5e1f0a2b-0d3e-4c55-9a8e-1b2c3d4e5f60";
  const form: CardRecord = {
    ...record,
    uiId: FORM_ID,
    title: "Sample Banking",
    spec: {
      components: [
        { id: "root", component: "FormFlow", children: ["app", "key"], submitLabel: "Save to Vault", action: { event: { name: "submit" } } },
        { id: "app", component: "TextField", label: "Application ID (from the Sample Banking control panel)", description: "Under API applications, the long id beside the name.", value: { path: "/answers/application_id" } },
        { id: "key", component: "VaultField", label: "Private key: open the .pem file in a text editor and paste all of it, including the BEGIN and END lines", value: { path: "/__vault/private_key" } },
      ],
    },
    data: { answers: { application_id: "" } },
    finalActions: ["submit"],
  };
  const formGateway = { request: vi.fn(async () => ({ ok: true, payload: { card: form } })) };
  const reference = { source: "vault", provider: "easy", id: "item-7f3a" };
  /** The runtime's row for the press (runtime/src/ui-cards/compose.ts): the vault field carries its reference. */
  const values = { "answers/application_id": APP_ID, "__vault/private_key": reference };
  const readable = Object.entries(values).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const durableText = `Sample Banking: submit\n${readable.join("\n")}\n\n<!-- ui_response:${FORM_ID} ${JSON.stringify({ action: "submit", round: 1, revision: 1, values })} -->`;
  const fields = (bubble: HTMLElement) =>
    [...bubble.querySelectorAll(".uc-response-field")].map((field) => ({
      label: field.querySelector(".uc-response-label")?.firstChild?.textContent ?? null,
      value: field.querySelector(".uc-response-value")?.textContent ?? null,
    }));

  it("draws the card's title, then one field per line, each its short label and its value", async () => {
    render(<UiResponseCard entry={parseUiResponseEntry(durableText)!} />);
    ensureCardRecord(formGateway, FORM_ID, "agent:main:aa:test");
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    await waitFor(() => expect(fields(bubble)[0]?.label).toBe("Application ID"));
    expect(bubble).toHaveAttribute("data-layout", "receipt");
    expect(bubble.querySelector(".uc-response-title")).toHaveTextContent(/^Sample Banking$/);
    expect(fields(bubble)).toEqual([
      { label: "Application ID", value: APP_ID },
      { label: "Private key", value: "Saved to vault" },
    ]);
    // Nothing joined on one line, and the form's only button is not named: the title says what was answered.
    expect(bubble.textContent).not.toContain(" · ");
    expect(bubble.textContent).not.toContain("Save to Vault");
    // A screen reader hears each label and its value apart.
    expect(bubble.querySelector(".uc-response-label .sr-only")).toHaveTextContent(":");
  });

  it("keeps its shape before the record arrives: the receipt from the keys the runtime wrote", () => {
    render(<UiResponseCard entry={parseUiResponseEntry(durableText)!} />);
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble).toHaveAttribute("data-layout", "receipt");
    expect(bubble.querySelector(".uc-response-title")).toHaveTextContent(/^Sample Banking$/);
    expect(fields(bubble)).toEqual([
      { label: "Application id", value: APP_ID },
      { label: "Private key", value: "Saved to vault" },
    ]);
  });

  it("never shows a secret field's value, its capture ticket or its vault reference, only the marker behind a lock", async () => {
    // The browser's preview of the press holds the ticket id; the runtime's row the vault reference.
    const preview = parseUiResponseEntry("Sample Banking: submit", {
      uiResponse: { uiId: FORM_ID, action: "submit", round: 1, revision: 1, values: { "answers/application_id": APP_ID, "__vault/private_key": "vt_abcdefghijklmnopqrst" } },
    })!;
    render(
      <>
        <UiResponseCard entry={preview} />
        <UiResponseCard entry={parseUiResponseEntry(durableText)!} />
      </>,
    );
    ensureCardRecord(formGateway, FORM_ID, "agent:main:aa:test");
    const bubbles = [...document.querySelectorAll<HTMLElement>('[data-ui-cards="response"]')];
    await waitFor(() => expect(fields(bubbles[0])[1]?.label).toBe("Private key"));
    for (const bubble of bubbles) {
      const masked = bubble.querySelector('.uc-response-field[data-secret="true"]') as HTMLElement;
      expect(masked.querySelector(".uc-response-value")).toHaveTextContent(/^Saved to vault$/);
      expect(masked.querySelector(".uc-response-value .uc-secret svg.uc-secret-lock")).toHaveAttribute("aria-hidden", "true");
      expect(bubble.textContent).not.toContain("vt_");
      expect(bubble.textContent).not.toContain("item-7f3a");
      expect(bubble.textContent).not.toContain('"source"');
    }
    // The preview and the runtime's row draw the same receipt, so the row keeps its size when one replaces the other.
    expect(bubbles[0].outerHTML).toBe(bubbles[1].outerHTML);
  });

  it("never takes a field's help text for its label, whether the agent put it in the label or in the description", () => {
    const summary = describeUiResponse(parseUiResponseEntry(durableText)!, form);
    expect(summary.rows.map((row) => row.label)).toEqual(["Application ID", "Private key"]);
    for (const row of summary.rows) {
      expect(row.label).not.toMatch(/control panel|BEGIN|Under API applications/);
    }
  });

  it("gives the same words as plain text, the title and each field on a line of its own", () => {
    expect(describeUiResponse(parseUiResponseEntry(durableText)!, form).text).toBe(`Sample Banking\nApplication ID: ${APP_ID}\nPrivate key: Saved to vault`);
  });

  // The same day: the answered card itself read each field back under its whole label, help and all, in a column that
  // left its value a few characters wide. The card and the receipt now read a field back from one rule.
  it("names each field and draws the secret as the answered card's own read-back does", async () => {
    const answered: CardRecord = { ...form, spec: { root: "root", components: form.spec.components }, data: { answers: { application_id: APP_ID } }, state: "answered" };
    render(
      <>
        <UiResponseCard entry={parseUiResponseEntry(durableText)!} />
        <UiSurface card={answered} onAction={vi.fn()} readOnly answered="submit" answeredSecrets={["private_key"]} density="comfortable" live />
      </>,
    );
    ensureCardRecord(formGateway, FORM_ID, "agent:main:aa:test");
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    await waitFor(() => expect(fields(bubble)[0]?.label).toBe("Application ID"));
    const readBack = [...document.querySelectorAll<HTMLElement>(".uc-field[data-answered]")];
    expect(readBack.map((field) => field.querySelector(".uc-field-label")?.textContent)).toEqual(fields(bubble).map((field) => field.label));
    expect(readBack.map((field) => field.querySelector(".uc-field-answer")?.textContent)).toEqual(fields(bubble).map((field) => field.value));
    // One marker, drawn alike: the lock and the word.
    const secrets = [bubble, readBack[1]].map((where) => where.querySelector(".uc-secret")?.outerHTML);
    expect(secrets[0]).toBeTruthy();
    expect(secrets[1]).toBe(secrets[0]);
  });
});

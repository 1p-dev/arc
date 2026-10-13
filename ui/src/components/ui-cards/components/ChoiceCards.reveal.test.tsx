/**
 * A question's answer (DECISIONS 88, the quiz skill's pick-and-reveal): the card carries the right option and a note
 * from the start, draws nothing of them until the person picks, then marks the pick right or wrong in the same frame,
 * ticks the right option, unfolds the note under the options and says it to a screen reader, and locks the choice.
 * Shown from the host's state alone (the press on its way, the card answered or closed), so a reset hides it again.
 */
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface, { type UiPress } from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import ChoiceCards from "./ChoiceCards";
import { host } from "./test-host-b";

const recipe = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/pick-and-reveal.json"), "utf8")) as {
  title: string;
  components: CardSpec["components"];
  data: Record<string, unknown>;
  finalActions: string[];
};
const NOTE = "The Grand Harbour, with Valletta on one side and the Three Cities on the other.";

function question(over: Partial<CardRecord> = {}, data: Record<string, unknown> = {}, components = recipe.components): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_quizrevealquestion01",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: recipe.title,
    spec: { components },
    data: { ...recipe.data, ...data },
    finalActions: recipe.finalActions,
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    answeredEntryId: null,
    ...over,
  };
}

const radio = (name: RegExp) => screen.getByRole("radio", { name });
const reveals = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".uc-choice")].map((option) => option.getAttribute("data-reveal"));
/** The polite region's words, which arrive a frame after the region itself. */
async function said(): Promise<string> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });
  return screen.getByRole("status").textContent ?? "";
}

let offsetHeight: PropertyDescriptor | undefined;
beforeEach(() => {
  // jsdom lays nothing out: the note is 40 px tall, so its unfolding is a real move.
  offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("uc-reveal-inner") ? 40 : 0;
    },
  });
});
afterEach(() => {
  if (offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
  vi.restoreAllMocks();
});

describe("a question's answer before the pick", () => {
  it("draws exactly the markup of the same choice with no reveal: nothing of the answer is in the page", async () => {
    const first = render(<UiSurface card={question()} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Dubrovnik");
    // Each draw numbers its options' ids afresh (ChoiceCards.tsx): the markup is compared without the numbers.
    const unnumbered = (html: string) => html.replace(/choices-\d+/g, "choices-n");
    const withReveal = unnumbered(first.container.innerHTML);
    first.unmount();
    const bare = recipe.components.map((component) => {
      if (component.component !== "ChoiceCards") return component;
      const { reveal: _reveal, ...rest } = component;
      return rest as typeof component;
    });
    const { reveal: _data, ...dataWithout } = recipe.data;
    const second = render(<UiSurface card={{ ...question({}, {}, bare), data: dataWithout }} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Dubrovnik");
    expect(withReveal).toBe(unnumbered(second.container.innerHTML));
    expect(withReveal).not.toMatch(/Grand Harbour|data-reveal|uc-reveal/);
  });
});

describe("a question answered on the tap, through the real surface", () => {
  it("marks a wrong pick crossed and the right option ticked as the tap is sent, unfolds the note and says it", async () => {
    const presses: UiPress[] = [];
    const card = question();
    const { container, rerender } = render(<UiSurface card={card} onAction={(press) => presses.push(press)} readOnly={false} live />);
    await screen.findByText("Kotor");
    fireEvent.click(radio(/^Kotor/));
    expect(presses).toEqual([expect.objectContaining({ name: "answer", values: { pick: "kotor" } })]);
    // The mount marks the press on its way: in that frame the card shows the verdict.
    rerender(<UiSurface card={card} onAction={(press) => presses.push(press)} readOnly={false} sending="answer" live />);
    expect(reveals(container)).toEqual(["other", "wrong", "right", "other"]);
    expect(container.querySelector('[data-reveal="wrong"] .uc-reveal-mark')).not.toBeNull();
    expect(container.querySelector('.uc-choice[data-reveal="right"] .uc-reveal-mark[data-reveal="right"]')).not.toBeNull();
    expect(container.querySelectorAll(".uc-reveal-mark[data-enter]")).toHaveLength(2);
    // Each option's name says how it stands (jsdom's name reading puts a space at the span's edge; a browser does not).
    expect(radio(/^Kotor/)).toHaveAccessibleName(/^Kotor ?, your answer, not right$/);
    expect(radio(/^Valletta/)).toHaveAccessibleName(/^Valletta ?, the right answer$/);
    const note = container.querySelector(".uc-reveal") as HTMLElement;
    expect(note.querySelector(".uc-reveal-inner")).toHaveAttribute("data-reveal", "wrong");
    expect(note.querySelector("b")?.textContent).toBe("Valletta");
    expect(note.querySelector(".uc-reveal-note")?.textContent).toBe(NOTE);
    // Arriving on the tap, it unfolds from nothing.
    expect(note.style.height).not.toBe("auto");
    expect(await said()).toBe(`Not right. The answer is Valletta. ${NOTE}`);
  });

  it("ticks a right pick alone and says so", async () => {
    const card = question();
    const { container, rerender } = render(<UiSurface card={card} onAction={() => {}} readOnly={false} live />);
    await screen.findByText("Valletta");
    fireEvent.click(radio(/^Valletta/));
    rerender(<UiSurface card={card} onAction={() => {}} readOnly={false} sending="answer" live />);
    expect(reveals(container)).toEqual(["other", "other", "right", "other"]);
    expect(container.querySelectorAll(".uc-reveal-mark")).toHaveLength(1);
    expect(container.querySelector(".uc-reveal-inner")).toHaveAttribute("data-reveal", "right");
    expect(await said()).toBe(`Right. Valletta. ${NOTE}`);
  });

  it("locks the choice once the answer is shown: no second pick, no second press", async () => {
    const onAction = vi.fn();
    const card = question();
    const { rerender } = render(<UiSurface card={card} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Kotor");
    fireEvent.click(radio(/^Kotor/));
    rerender(<UiSurface card={card} onAction={onAction} readOnly={false} sending="answer" live />);
    fireEvent.click(radio(/^Rhodes/));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(radio(/^Rhodes/)).toHaveAttribute("aria-checked", "false");
    for (const option of screen.getAllByRole("radio")) expect(option).toHaveAttribute("aria-disabled", "true");
  });

  it("answers from the keyboard as from a tap", async () => {
    const onAction = vi.fn();
    const card = question();
    const { container, rerender } = render(<UiSurface card={card} onAction={onAction} readOnly={false} live />);
    await screen.findByText("Dubrovnik");
    const first = radio(/^Dubrovnik/);
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    fireEvent.keyDown(radio(/^Kotor/), { key: "Enter" });
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ name: "answer", values: { pick: "kotor" } }));
    rerender(<UiSurface card={card} onAction={onAction} readOnly={false} sending="answer" live />);
    expect(reveals(container)).toEqual(["other", "wrong", "right", "other"]);
  });
});

describe("a question drawn settled", () => {
  it("shows the answer of a question closed with no pick, nothing marked wrong", async () => {
    const { container } = render(<UiSurface card={question({ state: "closed" })} onAction={() => {}} answered live />);
    await screen.findByText("Dubrovnik");
    expect(reveals(container)).toEqual(["other", "other", "right", "other"]);
    expect(container.querySelector(".uc-reveal-inner")).toHaveAttribute("data-reveal", "none");
    expect(await said()).toBe(`The answer is Valletta. ${NOTE}`);
  });

  it("draws an answered question at rest after a remount, the pick a list as a channel writes it", async () => {
    const { container } = render(<UiSurface card={question({ state: "answered", answeredEntryId: "e1" }, { pick: ["kotor"] })} onAction={() => {}} answered="answer" live />);
    await screen.findByText("Kotor");
    expect(reveals(container)).toEqual(["other", "wrong", "right", "other"]);
    expect((container.querySelector(".uc-reveal") as HTMLElement).style.height).toBe("auto");
    expect(container.querySelectorAll(".uc-reveal-mark[data-enter]")).toHaveLength(0);
  });

  it("hides the answer and unlocks the choice when the agent resets the card", async () => {
    const answered = question({ state: "answered", answeredEntryId: "e1" }, { pick: "kotor" });
    const { container, rerender } = render(<UiSurface card={answered} onAction={() => {}} readOnly={false} answered="answer" live />);
    await screen.findByText("Kotor");
    expect(container.querySelector(".uc-reveal")).not.toBeNull();
    rerender(<UiSurface card={{ ...answered, state: "open", round: 2, revision: 2, answeredEntryId: null }} onAction={() => {}} readOnly={false} live />);
    expect(container.querySelector(".uc-reveal")).toBeNull();
    expect(reveals(container)).toEqual([null, null, null, null]);
    expect(radio(/^Rhodes/)).toHaveAttribute("aria-disabled", "false");
  });
});

describe("several right", () => {
  it("is checked with the footer: the picks are marked once Check is pressed", () => {
    const options = [
      { value: "kotor", title: "Kotor" },
      { value: "valletta", title: "Valletta" },
      { value: "rhodes", title: "Rhodes" },
    ];
    const action = { event: { name: "answer" } };
    const reveal = { answer: ["kotor", "valletta"], note: "Both walled ports." };
    const h = host("q");
    const { container, rerender } = render(<ChoiceCards {...h} options={options} variant="multipleSelection" chooseLabel="Check" action={action} reveal={reveal} value={[]} />);
    expect(container.querySelector(".uc-reveal")).toBeNull();
    rerender(<ChoiceCards {...h} options={options} variant="multipleSelection" chooseLabel="Check" action={action} reveal={reveal} value={["valletta", "rhodes"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "answer", context: { value: ["valletta", "rhodes"] } });
    rerender(<ChoiceCards {...h} options={options} variant="multipleSelection" chooseLabel="Check" action={action} reveal={reveal} value={["valletta", "rhodes"]} sending="answer" />);
    expect(reveals(container)).toEqual(["right", "right", "wrong"]);
    expect(container.querySelector(".uc-reveal b")?.textContent).toBe("Kotor, Valletta");
  });
});

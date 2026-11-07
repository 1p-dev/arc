/** @vitest-environment jsdom */
/**
 * A card's edits as the person makes them (private-repo task card-edits-reach-the-agent), through the real surface:
 * a button's changedLabel once a field differs from what the card drew, back when it does not; the fields saved for the
 * agent about two seconds after the last change, only while the card can be answered here; and a failed save said
 * quietly, kept, and tried again.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./canon";
import type { CardRecord } from "./cardRecord";
import { RETRY_DELAY_MS, SAVE_DELAY_MS, type SaveValues } from "./live-sync";

const SPEC = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["heading", "to", "body", "revise"] },
    { id: "heading", component: "Text", text: { path: "/heading" } },
    { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
    { id: "body", component: "TextField", label: "Message", variant: "longText", value: { path: "/body" } },
    { id: "revise", component: "Button", label: "Ask for changes", changedLabel: "Review changes", action: { event: { name: "revise" } } },
  ],
} as CardRecord["spec"];

function record(over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_livesynclivesyncliv",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Email to Frank",
    spec: SPEC,
    data: { heading: "Draft", to: "frank@example.com", body: "Hi Frank" },
    finalActions: ["revise"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
    ...over,
  };
}

const body = () => screen.getByRole("textbox", { name: "Message" });
const type = (value: string) => fireEvent.change(body(), { target: { value } });
const sync = () => document.querySelector('[data-ui-cards="sync"]');

beforeEach(() => {
  window.sessionStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("a button's changed label", () => {
  it("reads its changedLabel once a field differs from what the card drew, and its own label once it does not", () => {
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    expect(screen.getByRole("button", { name: "Ask for changes" })).toBeInTheDocument();
    type("Hi Frank, numbers attached");
    expect(screen.getByRole("button", { name: "Review changes" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ask for changes" })).toBeNull();
    type("Hi Frank");
    expect(screen.getByRole("button", { name: "Ask for changes" })).toBeInTheDocument();
  });

  it("presses as before: the same action, with the person's values", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    type("Hi Frank, numbers attached");
    fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
    expect(onAction).toHaveBeenLastCalledWith({ name: "revise", context: {}, values: { to: "frank@example.com", body: "Hi Frank, numbers attached" } });
  });
});

describe("the save of what the person types", () => {
  it("saves every field about two seconds after the last change, once, and not again for the same values", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank,");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS - 100));
    type("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS - 100));
    expect(save).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(100));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenLastCalledWith({ to: "frank@example.com", body: "Hi Frank, numbers attached" });
    type("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS * 2));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves a change undone too, so the agent reads what the card shows", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank!");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    type("Hi Frank");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    expect(save.mock.calls.map(([values]) => values.body)).toEqual(["Hi Frank!", "Hi Frank"]);
  });

  it("saves nothing on a card that cannot be answered here: read only (another chat's, or a press on its way) or answered", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    for (const props of [{ readOnly: true }, { readOnly: false, card: record({ state: "answered" }) }]) {
      const { unmount } = render(<UiSurface card={record()} onAction={vi.fn()} saveValues={save} {...props} />);
      expect(sync()).toBeNull();
      unmount();
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("says a failed save quietly, keeps what was typed, and tries again", async () => {
    const outcomes: Array<"saved" | "failed"> = ["failed", "saved"];
    const save = vi.fn<SaveValues>(async () => outcomes.shift() ?? "saved");
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    expect(sync()).toBeEmptyDOMElement();
    expect(sync()).toHaveAttribute("role", "status");
    type("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    expect(sync()).toHaveTextContent("Your changes are not saved yet. They stay on this page and go with your answer.");
    expect(body()).toHaveValue("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(RETRY_DELAY_MS));
    expect(save).toHaveBeenCalledTimes(2);
    expect(sync()).toBeEmptyDOMElement();
  });

  it("stops saving, quietly, a card that moved on (answered elsewhere, or changed by the agent)", async () => {
    const save = vi.fn<SaveValues>(async () => "moved");
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS + RETRY_DELAY_MS * 2));
    expect(save).toHaveBeenCalledTimes(1);
    expect(sync()).toBeEmptyDOMElement();
  });

  it("says a save refused for what was typed, and tries it again only with the next change", async () => {
    const outcomes: Array<"refused" | "saved"> = ["refused", "saved"];
    const save = vi.fn<SaveValues>(async () => outcomes.shift() ?? "saved");
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank, numbers attached");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    expect(sync()).toHaveTextContent("Your changes are not saved yet.");
    await act(async () => vi.advanceTimersByTime(RETRY_DELAY_MS * 3));
    expect(save).toHaveBeenCalledTimes(1);
    type("Hi Frank, numbers attached.");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    expect(save).toHaveBeenCalledTimes(2);
    expect(sync()).toBeEmptyDOMElement();
  });

  it("sends a field cleared to nothing as null, so the save says it is empty", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    render(<UiSurface card={record({ data: { heading: "Draft", body: "Hi Frank" } })} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank!");
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS));
    expect(save).toHaveBeenLastCalledWith({ to: null, body: "Hi Frank!" });
  });

  it("drops a save still waiting when the agent changes the card: what was typed belongs to the old revision", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    const { rerender } = render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank, numbers attached");
    rerender(<UiSurface card={record({ revision: 2, data: { heading: "Draft", to: "frank@example.com", body: "Redrawn" } })} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    await act(async () => vi.advanceTimersByTime(SAVE_DELAY_MS * 2));
    expect(save).not.toHaveBeenCalled();
    expect(body()).toHaveValue("Redrawn");
  });

  it("sends a save still waiting when the card is put away", async () => {
    const save = vi.fn<SaveValues>(async () => "saved");
    const { unmount } = render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} saveValues={save} />);
    type("Hi Frank, numbers attached");
    unmount();
    expect(save).toHaveBeenCalledWith({ to: "frank@example.com", body: "Hi Frank, numbers attached" });
  });
});

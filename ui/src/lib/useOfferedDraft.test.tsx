/** @vitest-environment jsdom */
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useOfferedDraft } from "./useOfferedDraft";
import { CHAT_DRAFT_OFFERED_EVENT, type ChatDraftOffered } from "./chat-draft-handoff";

/**
 * Review of #195: an app's draft is offered to a composer, never written into one the person is typing in (Frank's
 * rule: nothing moves under the person's hands). A focused composer keeps its text and its caret; the offer waits and
 * joins when the person leaves it. The draft is also saved for the chat (`offerChatDraft`), so nothing is lost.
 */

const KEY = "agent:main:main";

function Harness({ io }: { io: Parameters<typeof useOfferedDraft>[1] }) {
  useOfferedDraft(KEY, io);
  return <textarea data-testid="box" defaultValue="I was typing in the middle" />;
}

function mount() {
  const written: string[] = [];
  const held: { box: HTMLTextAreaElement | null } = { box: null };
  const io = {
    focusedBox: () => (document.activeElement === held.box ? held.box : null),
    read: () => held.box?.value ?? "",
    write: (text: string) => {
      written.push(text);
      if (!held.box) return;
      held.box.value = text;
      held.box.setSelectionRange(text.length, text.length);
    },
  };
  const view = render(<Harness io={io} />);
  const box = view.getByTestId("box") as HTMLTextAreaElement;
  held.box = box;
  return { box, written, view };
}

const offer = (text: string, sessionKey = KEY) =>
  act(() => {
    window.dispatchEvent(new CustomEvent<ChatDraftOffered>(CHAT_DRAFT_OFFERED_EVENT, { detail: { sessionKey, text } }));
  });

afterEach(() => vi.restoreAllMocks());

describe("a draft offered to a composer", () => {
  it("leaves the text and the caret alone while the person is typing there", () => {
    const { box, written } = mount();
    box.focus();
    box.setSelectionRange(6, 6);
    offer("The second logo.");
    expect(written).toEqual([]);
    expect(box.value).toBe("I was typing in the middle");
    expect([box.selectionStart, box.selectionEnd]).toEqual([6, 6]);
  });

  it("joins what was offered once the person leaves the composer, in one go for several offers", async () => {
    const { box, written } = mount();
    box.focus();
    offer("One.");
    offer("Two.");
    expect(written).toEqual([]);
    await act(async () => box.blur());
    expect(written).toEqual(["I was typing in the middle\n\nOne.\n\nTwo."]);
  });

  it("joins at once when the person is not typing in it", () => {
    const { written } = mount();
    offer("The second logo.");
    expect(written).toEqual(["I was typing in the middle\n\nThe second logo."]);
  });

  it("ignores text offered to another chat, focused or not", async () => {
    const { box, written } = mount();
    offer("Not yours.", "agent:main:other");
    box.focus();
    offer("Not yours either.", "agent:main:other");
    await act(async () => box.blur());
    expect(written).toEqual([]);
  });

  it("drops a waiting offer when the composer goes away, and joins nothing later", async () => {
    const { box, written, view } = mount();
    box.focus();
    offer("Waiting.");
    view.unmount();
    await act(async () => box.blur());
    expect(written).toEqual([]);
  });
});

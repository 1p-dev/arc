import { afterEach, describe, expect, it } from "vitest";
import { CHAT_DRAFT_OFFERED_EVENT, DRAFT_APP_MAX_CHARS, joinedDraft, offerChatDraft, type ChatDraftOffered } from "./chat-draft-handoff";
import { composerDraftStorageKey, readComposerDraft, writeComposerDraft } from "./composer-drafts";

/**
 * Text handed to a chat's composer from elsewhere in Arc (`chat-draft-handoff.ts`): it joins the chat's saved draft
 * after what the person already wrote, and an open composer is told the offered text alone. It is never sent.
 */

const KEY = "agent:main:main";

afterEach(() => {
  window.localStorage.clear();
});

describe("a draft joined with offered text", () => {
  it.each([
    ["nothing saved", null, "Yes."],
    ["undefined", undefined, "Yes."],
    ["an empty draft", "", "Yes."],
    ["only white space", "  \n\t", "Yes."],
  ])("is the offered text alone over %s", (_why, existing, offered) => {
    expect(joinedDraft(existing, offered)).toBe(offered);
  });

  it("puts the offered text after what was written, a blank line between", () => {
    expect(joinedDraft("I think", "Yes.")).toBe("I think\n\nYes.");
  });

  it("drops trailing white space from what was written before joining", () => {
    expect(joinedDraft("I think  \n\n", "Yes.")).toBe("I think\n\nYes.");
  });

  it("does not add the same text twice when it is offered again", () => {
    const once = joinedDraft("I think", "Yes.");
    expect(joinedDraft(once, "Yes.")).toBe(once);
    expect(joinedDraft(`${once}\n`, "Yes.")).toBe(once);
  });
});

describe("the review of #195: alternating offers do not grow the draft", () => {
  it("keeps one copy of each text when two are offered in turn, over and over", () => {
    let draft = "";
    for (let i = 0; i < 10; i += 1) draft = joinedDraft(draft, i % 2 === 0 ? "a" : "b");
    expect(draft).toBe("a\n\nb");
  });

  it("does not add a text the person already wrote as a paragraph of their own", () => {
    expect(joinedDraft("Hello.\n\nYes.\n\nAnd then", "Yes.")).toBe("Hello.\n\nYes.\n\nAnd then");
  });

  it("still adds a text that only appears inside a longer paragraph", () => {
    expect(joinedDraft("I said yes.", "yes")).toBe("I said yes.\n\nyes");
  });

  it("stops adding once the draft is as long as an app may make it", () => {
    const long = "x".repeat(DRAFT_APP_MAX_CHARS);
    expect(joinedDraft(long, "More.")).toBe(long);
  });
});

describe("offering a chat a draft", () => {
  it("writes the offered text to the chat's composer draft when it had none", () => {
    offerChatDraft(KEY, "The second logo.");
    expect(readComposerDraft(KEY)).toBe("The second logo.");
    expect(window.localStorage.getItem(composerDraftStorageKey(KEY))).toContain("The second logo.");
  });

  it("joins the offered text after the draft the person had saved", () => {
    writeComposerDraft(KEY, "Thinking about it:");
    offerChatDraft(KEY, "The second logo.");
    expect(readComposerDraft(KEY)).toBe("Thinking about it:\n\nThe second logo.");
  });

  it("touches only that chat's draft", () => {
    writeComposerDraft("agent:main:other", "Another chat's words");
    offerChatDraft(KEY, "The second logo.");
    expect(readComposerDraft("agent:main:other")).toBe("Another chat's words");
  });

  it("tells an open composer the offered text alone, not the joined draft", () => {
    writeComposerDraft(KEY, "Thinking about it:");
    const seen: ChatDraftOffered[] = [];
    const hear = (event: Event) => seen.push((event as CustomEvent<ChatDraftOffered>).detail);
    window.addEventListener(CHAT_DRAFT_OFFERED_EVENT, hear);
    offerChatDraft(KEY, "The second logo.");
    window.removeEventListener(CHAT_DRAFT_OFFERED_EVENT, hear);
    expect(seen).toEqual([{ sessionKey: KEY, text: "The second logo." }]);
  });

  it("tells the window it is given, and no other", () => {
    const target = new EventTarget();
    const onTarget: ChatDraftOffered[] = [];
    const onWindow: ChatDraftOffered[] = [];
    const hearWindow = (event: Event) => onWindow.push((event as CustomEvent<ChatDraftOffered>).detail);
    target.addEventListener(CHAT_DRAFT_OFFERED_EVENT, (event) => onTarget.push((event as CustomEvent<ChatDraftOffered>).detail));
    window.addEventListener(CHAT_DRAFT_OFFERED_EVENT, hearWindow);
    offerChatDraft(KEY, "Yes.", target as unknown as Window);
    window.removeEventListener(CHAT_DRAFT_OFFERED_EVENT, hearWindow);
    expect(onTarget).toEqual([{ sessionKey: KEY, text: "Yes." }]);
    expect(onWindow).toEqual([]);
  });
});

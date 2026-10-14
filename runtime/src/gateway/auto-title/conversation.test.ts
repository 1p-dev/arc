/**
 * The eligibility table for the server-side auto-titler.
 *
 * Every rule here was the browser's, and each one is pinned in both directions:
 * the chat that must be titled and the chat that must not. Two of them are
 * regressions with dates on them -- the tool-heavy chat whose first assistant
 * message carries no text (2026-07-01), and the attachment-only message that
 * has no prose at all -- and those are the cases a rewrite silently loses.
 */
import { describe, expect, it } from "vitest";
import { appendAttachmentManifestToText } from "../../sessions/chat-attachment-manifest-codec.js";
import {
  autoTitleMessageText,
  type AutoTitleMessage,
  CONTEXT_MAX,
  cleanAutoTitle,
  describeAttachments,
  gatherAutoTitleConversation,
  isAutoTitleScope,
  isConversationTitleable,
  isTitleEligibleForAutoTitle,
  MIN_WORDS_BEFORE_TITLE,
  TITLE_MAX_CHARS,
  toAutoTitleMessage,
} from "./conversation.js";

const photo = {
  workspaceId: "workspace-test",
  path: "attachments/2026/aug/10/holiday.jpg",
  fileName: "holiday.jpg",
  mimeType: "image/jpeg",
  size: 2048,
};
const secondPhoto = { ...photo, path: "attachments/b.jpg", fileName: "b.jpg" };
const thirdPhoto = { ...photo, path: "attachments/c.jpg", fileName: "c.jpg" };
const fourthPhoto = { ...photo, path: "attachments/d.jpg", fileName: "d.jpg" };

/** A block of `count` distinct words, so word counts are exact rather than approximate. */
function words(count: number, stem = "word"): string {
  return Array.from({ length: count }, (_, i) => `${stem}${i}`).join(" ");
}

function user(text: string): AutoTitleMessage {
  return { role: "user", text };
}
function assistant(text: string): AutoTitleMessage {
  return { role: "assistant", text };
}

describe("autoTitleMessageText", () => {
  it("strips the attachment manifest so it cannot become the chat title", () => {
    const text = appendAttachmentManifestToText("look at this photo", [photo]);
    const result = autoTitleMessageText(text);
    expect(result).toBe("look at this photo");
    expect(result).not.toContain("chat-attachments");
    expect(result).not.toContain("workspaceId");
  });

  it("describes an attachment-only message by its filenames", () => {
    expect(autoTitleMessageText(appendAttachmentManifestToText("", [photo]))).toBe("Shared a file: holiday.jpg");
  });

  it("names the first few files and counts the rest", () => {
    const text = appendAttachmentManifestToText("", [photo, secondPhoto, thirdPhoto, fourthPhoto]);
    expect(autoTitleMessageText(text)).toBe("Shared 4 files: holiday.jpg, b.jpg, c.jpg and 1 more");
  });

  it("reads text out of structured content blocks", () => {
    expect(
      autoTitleMessageText([
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ]),
    ).toBe("first\nsecond");
  });

  it("returns empty for a message with nothing to title from", () => {
    expect(autoTitleMessageText("")).toBe("");
  });
});

describe("describeAttachments", () => {
  it("says nothing about no attachments", () => {
    expect(describeAttachments([])).toBe("");
  });

  it("falls back to a count when nothing is named", () => {
    expect(describeAttachments([{}, {}])).toBe("Shared 2 attachments");
    expect(describeAttachments([{}])).toBe("Shared an attachment");
  });
});

describe("toAutoTitleMessage", () => {
  it("keeps a person's message", () => {
    expect(toAutoTitleMessage({ role: "user", content: "how do I export invoices" })).toEqual({
      role: "user",
      text: "how do I export invoices",
    });
  });

  it("drops runtime envelopes persisted as user text", () => {
    expect(toAutoTitleMessage({ role: "user", content: "[[oc:tools-loaded]]" })).toBeUndefined();
    expect(toAutoTitleMessage({ role: "user", content: "[[e:telegram:inbound]] hello" })).toBeUndefined();
  });

  it("drops typed system entries and internal-system provenance", () => {
    expect(
      toAutoTitleMessage({
        role: "user",
        content: "[system] Model fell back.",
        playerOneSystem: { type: "model-fallback" },
      }),
    ).toBeUndefined();
    expect(
      toAutoTitleMessage({ role: "user", content: "a restart notice", provenance: { kind: "internal_system" } }),
    ).toBeUndefined();
  });

  it("drops a tool result carried on a user row", () => {
    expect(
      toAutoTitleMessage({ role: "user", content: [{ type: "toolResult", toolCallId: "t1", output: "done" }] }),
    ).toBeUndefined();
  });

  it("drops a text-less assistant tool call but keeps its prose siblings", () => {
    expect(
      toAutoTitleMessage({ role: "assistant", content: [{ type: "toolCall", name: "read_file", arguments: {} }] }),
    ).toBeUndefined();
    expect(
      toAutoTitleMessage({
        role: "assistant",
        content: [
          { type: "text", text: "Reading the file now." },
          { type: "toolCall", name: "read_file" },
        ],
      }),
    ).toEqual({ role: "assistant", text: "Reading the file now." });
  });

  it("ignores rows that are not messages at all", () => {
    expect(toAutoTitleMessage(undefined)).toBeUndefined();
    expect(toAutoTitleMessage({ role: "tool", content: "x" })).toBeUndefined();
  });
});

describe("gatherAutoTitleConversation", () => {
  it("has nothing to title when nobody has spoken", () => {
    const convo = gatherAutoTitleConversation([assistant(words(200))]);
    expect(convo.hasUserMessage).toBe(false);
    expect(convo.words).toBe(0);
    expect(isConversationTitleable(convo)).toBe(false);
  });

  it("drops assistant text that precedes the first user turn", () => {
    const convo = gatherAutoTitleConversation([
      assistant("voice warm-up ready"),
      user("the real question"),
      assistant(words(200)),
    ]);
    expect(convo.prompt).not.toContain("voice warm-up ready");
    expect(convo.prompt.startsWith("User:\nthe real question")).toBe(true);
  });

  it("waits for a real assistant reply", () => {
    const convo = gatherAutoTitleConversation([user(words(MIN_WORDS_BEFORE_TITLE + 10))]);
    expect(convo.hasAssistantReply).toBe(false);
    expect(isConversationTitleable(convo)).toBe(false);
  });

  it("waits for enough words", () => {
    const convo = gatherAutoTitleConversation([user("hi"), assistant("hello")]);
    expect(convo.words).toBe(2);
    expect(convo.hasAssistantReply).toBe(true);
    expect(isConversationTitleable(convo)).toBe(false);
  });

  it("titles once the conversation crosses the word floor", () => {
    const convo = gatherAutoTitleConversation([user(words(10)), assistant(words(MIN_WORDS_BEFORE_TITLE - 10))]);
    expect(convo.words).toBe(MIN_WORDS_BEFORE_TITLE);
    expect(isConversationTitleable(convo)).toBe(true);
  });

  /**
   * 2026-07-01: pairing each user turn with the message straight after it made
   * a tool-heavy chat look unanswered forever, because that message is a
   * text-less tool call. The text-less rows never reach here; the prose that
   * follows them still counts.
   */
  it("counts the prose after a tool-only turn (the 2026-07-01 bug)", () => {
    const rows = [
      { role: "user", content: "summarize the invoices" },
      { role: "assistant", content: [{ type: "toolCall", name: "read_file" }] },
      { role: "user", content: [{ type: "toolResult", toolCallId: "t1", output: "..." }] },
      { role: "assistant", content: [{ type: "text", text: words(MIN_WORDS_BEFORE_TITLE) }] },
    ];
    const messages = rows.map(toAutoTitleMessage).filter((m): m is AutoTitleMessage => Boolean(m));
    const convo = gatherAutoTitleConversation(messages);
    expect(convo.hasAssistantReply).toBe(true);
    expect(convo.words).toBe(MIN_WORDS_BEFORE_TITLE + 3);
    expect(isConversationTitleable(convo)).toBe(true);
  });

  it("caps the prompt at CONTEXT_MAX while counting every word", () => {
    const long = words(2000);
    const convo = gatherAutoTitleConversation([user(long), assistant(long)]);
    expect(convo.words).toBe(4000);
    // The cap bounds the collected text; the role headings and the "..."
    // marker ride on top of it, so the prompt is a little longer than the cap.
    expect(convo.prompt.length).toBeLessThan(CONTEXT_MAX + 64);
    expect(convo.prompt).toContain("...");
  });
});

describe("isTitleEligibleForAutoTitle", () => {
  it("titles a chat with no row and a chat with no title", () => {
    expect(isTitleEligibleForAutoTitle(null)).toBe(true);
    expect(isTitleEligibleForAutoTitle({ title: null, titleSource: null })).toBe(true);
    expect(isTitleEligibleForAutoTitle({ title: "   ", titleSource: null })).toBe(true);
  });

  it("replaces a cheap machine title", () => {
    expect(isTitleEligibleForAutoTitle({ title: "how do I", titleSource: "derived" })).toBe(true);
    expect(isTitleEligibleForAutoTitle({ title: "New chat", titleSource: "system" })).toBe(true);
  });

  it("never overwrites a name a person gave the chat", () => {
    expect(isTitleEligibleForAutoTitle({ title: "Tax 2026", titleSource: "user" })).toBe(false);
  });

  it("never re-titles a chat a machine already named", () => {
    expect(isTitleEligibleForAutoTitle({ title: "Invoice export", titleSource: "auto" })).toBe(false);
  });

  it("leaves a legacy title of unknown provenance alone", () => {
    expect(isTitleEligibleForAutoTitle({ title: "Named before markers existed", titleSource: null })).toBe(false);
  });
});

describe("isAutoTitleScope", () => {
  it("titles the chats the operator opens", () => {
    expect(isAutoTitleScope("agent:main:aa:0d1f2e3a")).toBe(true);
    expect(isAutoTitleScope("agent:main:voice:call-1")).toBe(true);
    // The operator's own passthrough chat is listed and opened like any other.
    expect(isAutoTitleScope("agent:passthrough:aa:614f32bc")).toBe(true);
  });

  it("leaves infrastructure and spawned chats alone", () => {
    expect(isAutoTitleScope("agent:passthrough:openai:probe")).toBe(false);
    expect(isAutoTitleScope("agent:passthrough:auto-title:legacy")).toBe(false);
    expect(isAutoTitleScope("agent:general:subagent:job-9f")).toBe(false);
    expect(isAutoTitleScope("agent:main:cron:nightly")).toBe(false);
    expect(isAutoTitleScope("agent:main:telegram:12345")).toBe(false);
    expect(isAutoTitleScope("")).toBe(false);
  });
});

describe("cleanAutoTitle", () => {
  it("strips the quotes a model wraps a title in", () => {
    expect(cleanAutoTitle('"Exporting invoices"')).toBe("Exporting invoices");
    expect(cleanAutoTitle("'Exporting invoices'")).toBe("Exporting invoices");
  });

  it("caps the length", () => {
    const long = "x".repeat(TITLE_MAX_CHARS + 20);
    expect(cleanAutoTitle(long)).toHaveLength(TITLE_MAX_CHARS);
  });

  it("rejects an empty answer", () => {
    expect(cleanAutoTitle("   ")).toBeNull();
    expect(cleanAutoTitle('""')).toBeNull();
  });
});

/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageCopyButton } from "@/components/assistant-ui/thread/message-parts";
import { toCopyableMessageText } from "@/components/assistant-ui/thread/message-helpers";
import { stripSayTags } from "@/components/assistant-ui/thread/parsing";

afterEach(cleanup);

const AUDIO_REPLY = `<audio data-audio-say-result="1" controls data-compact="1" data-autoplay="1" src="workspace://workspace-id/audio/reply.mp3"></audio>
Got it, test received. Speak-back's on.`;

describe("message copy text", () => {
  it("omits rendered media markup from copied message text", () => {
    expect(toCopyableMessageText(AUDIO_REPLY)).toBe(
      "Got it, test received. Speak-back's on.",
    );
    expect(toCopyableMessageText(
      "Before\n<video controls><source src=\"clip.mp4\"></video>\n<iframe src=\"preview.html\"></iframe>\nAfter",
    )).toBe("Before\n\nAfter");
  });

  it("copies spoken words without the say markers that draw their voice quote", () => {
    expect(toCopyableMessageText(
      `${AUDIO_REPLY.split("\n")[0]}\n[[e:say]]Got it, test received.[[/e:say]]\nThe rest is in the notes.`,
    )).toBe("Got it, test received.\nThe rest is in the notes.");
    expect(toCopyableMessageText("[[e:say]]Hello there.[[/e:say]]")).toBe("Hello there.");
  });

  it("copies spoken words without single-bracket say markers either, the spelling a model sometimes writes", () => {
    expect(toCopyableMessageText("[e:say]Hello there.[/e:say]\n\nOn screen.")).toBe("Hello there.\n\nOn screen.");
    expect(toCopyableMessageText("[e:say]Hi.[[/e:say]] and [[e:say]]Bye.[/e:say]")).toBe("Hi. and Bye.");
  });

  it("keeps a say tag shown as code, as the chat shows it", () => {
    const inline = "Wrap speech in `[[e:say]]` or `[e:say]`.";
    expect(toCopyableMessageText(inline)).toBe(inline);
    expect(toCopyableMessageText("```\n[e:say]Hello[/e:say]\n```\n[e:say]Real.[/e:say]")).toBe(
      "```\n[e:say]Hello[/e:say]\n```\nReal.",
    );
  });

  it("preserves media tags when they are shown as code", () => {
    const inline = "Use `<audio controls></audio>` for native playback.";
    const fenced = "```html\n<audio controls></audio>\n```";

    expect(toCopyableMessageText(inline)).toBe(inline);
    expect(toCopyableMessageText(fenced)).toBe(fenced);
  });

  it("uses the cleaned text from the shared user and assistant copy button", () => {
    const writeText = vi.fn();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<MessageCopyButton text={AUDIO_REPLY} />);
    const copyButton = screen.getByTitle("Copy message");
    expect(copyButton).toHaveClass(
      "rounded-md",
      "p-1.5",
      "opacity-0",
      "pointer-events-none",
      "group-hover/message-copy:opacity-100",
      "group-focus-within/message-copy:opacity-100",
    );
    fireEvent.click(copyButton);

    expect(writeText).toHaveBeenCalledWith("Got it, test received. Speak-back's on.");
  });
});

describe("stripSayTags", () => {
  it("drops tags in either spelling and keeps the words between them", () => {
    expect(stripSayTags("[e:say]Hi.[[/e:say]] and [[e:say]]Bye.[/e:say]")).toBe("Hi. and Bye.");
    expect(stripSayTags("stray [/e:say] close")).toBe("stray  close");
  });

  it("leaves a tag inside inline code or a fenced block as written, as the chat reads it", () => {
    expect(stripSayTags("Use `[e:say]` here. [e:say]Real.[/e:say]")).toBe("Use `[e:say]` here. Real.");
    expect(stripSayTags("```\n[[e:say]]x[[/e:say]]\n```")).toBe("```\n[[e:say]]x[[/e:say]]\n```");
  });

  it("leaves a tag inside a tilde fence as written, and reads a shorter run of tildes as text", () => {
    const fenced = "~~~\n[[e:say]]x[[/e:say]]\n~~~";
    expect(stripSayTags(fenced)).toBe(fenced);
    expect(stripSayTags("~~~~\n~~~ [e:say]x[/e:say]\n~~~~\n[e:say]ok[/e:say]")).toBe("~~~~\n~~~ [e:say]x[/e:say]\n~~~~\nok");
    expect(stripSayTags("~~ [e:say]Hi[/e:say] ~~")).toBe("~~ Hi ~~");
  });

  it("drops a tag cut off at the very end, never one in code", () => {
    expect(stripSayTags("[e:say]Hi [[/e:say]")).toBe("Hi ");
    expect(stripSayTags("[e:say]Hi [")).toBe("Hi ");
    expect(stripSayTags("[e:say]One.[/e:say] then [e:sa")).toBe("One. then ");
    expect(stripSayTags("Chat only. [[e:say]")).toBe("Chat only. ");
    expect(stripSayTags("Chat only. [")).toBe("Chat only. [");
    expect(stripSayTags("Write `[e:sa")).toBe("Write `[e:sa");
  });

  it("takes a backtick inside a say block as speech, and an unclosed block to the end", () => {
    expect(stripSayTags("[e:say]it`s dry[/e:say] ok")).toBe("it`s dry ok");
    expect(stripSayTags("before [e:say]spoken to the end")).toBe("before spoken to the end");
  });
});

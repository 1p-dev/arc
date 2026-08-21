/**
 * #536, the quiet half.
 *
 * Sending a voice note with files attached clears the attachments. `reset()` is
 * the composer's only clear and it takes the text with it, so anything
 * half-written would go too — and nobody would report that as a bug. They would
 * retype and say nothing, which is exactly why it needs an assertion rather
 * than a comment.
 */

import { describe, expect, it, vi } from "vitest";

import { clearDraftAttachmentsKeepingText } from "@/components/assistant-ui/thread/composer";

function fakeComposer(text: string) {
  const calls: string[] = [];
  return {
    calls,
    getState: () => ({ text }),
    reset: vi.fn(() => calls.push("reset")),
    setText: vi.fn((next: string) => calls.push(`setText:${next}`)),
  };
}

describe("clearing a draft's attachments", () => {
  it("puts typed text straight back", () => {
    const composer = fakeComposer("half a thought");

    clearDraftAttachmentsKeepingText(composer);

    expect(composer.reset).toHaveBeenCalledTimes(1);
    expect(composer.setText).toHaveBeenCalledWith("half a thought");
    // Order matters: restoring before the reset would restore nothing.
    expect(composer.calls).toEqual(["reset", "setText:half a thought"]);
  });

  it("does not write an empty string back when nothing was typed", () => {
    const composer = fakeComposer("");

    clearDraftAttachmentsKeepingText(composer);

    expect(composer.reset).toHaveBeenCalledTimes(1);
    expect(composer.setText).not.toHaveBeenCalled();
  });

  it("survives a composer that reports no text field at all", () => {
    const composer = { getState: () => ({}), reset: vi.fn(), setText: vi.fn() };

    expect(() => clearDraftAttachmentsKeepingText(composer)).not.toThrow();
    expect(composer.reset).toHaveBeenCalledTimes(1);
    expect(composer.setText).not.toHaveBeenCalled();
  });
});

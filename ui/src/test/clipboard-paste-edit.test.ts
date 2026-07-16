import { describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_PASTE_CHAR_THRESHOLD,
  CLIPBOARD_PASTE_LINE_THRESHOLD,
  moveClipboardPasteIntoInput,
  shouldConvertClipboardPasteToAttachment,
  summariseClipboardText,
} from "@/components/assistant-ui/thread/clipboard";

const EXPORTED_CHAT_PASTE = [
  "[16/07/2026 10:24] Person A: Model A and Model B could suit normal users",
  "[16/07/2026 10:27] Person B: Question: Will long pasted text remain visible?",
  "",
  "A customer said visible text would help avoid duplicate content when pasting.",
  "",
  "If this is not planned, I can submit a feature request.",
  "[16/07/2026 10:27] Person C in reply to Person B:",
  `> \u200e\u2068Question: Will long pasted text remain visible?`,
  "It is available from the clipboard card's edit action.",
  "[16/07/2026 10:28] Person B: Great, thanks!",
  "[16/07/2026 10:28] Person C: [ Photo ]",
  "[16/07/2026 10:29] Person C: There may be an intermittent bug.",
  "[16/07/2026 10:30] Person C in reply to Person C:",
  `> \u200e\u2068There may be an intermittent bug.`,
  "It works in most cases, but occasionally fails.",
].join("\n");

describe("clipboard paste editing", () => {
  it("recognises a short multiline chat export as a clipboard attachment", () => {
    const summary = summariseClipboardText(EXPORTED_CHAT_PASTE);

    expect(EXPORTED_CHAT_PASTE.length).toBeLessThan(CLIPBOARD_PASTE_CHAR_THRESHOLD);
    expect(summary.lines).toBeGreaterThanOrEqual(CLIPBOARD_PASTE_LINE_THRESHOLD);
    expect(shouldConvertClipboardPasteToAttachment(EXPORTED_CHAT_PASTE)).toBe(true);
  });

  it("removes the card before merging into the latest input text", async () => {
    let inputText = "Draft before removal";
    let finishRemoval: (() => void) | undefined;
    const removeAttachment = vi.fn(() => new Promise<void>((resolve) => {
      finishRemoval = resolve;
    }));
    const setInputText = vi.fn((text: string) => {
      inputText = text;
    });

    const moving = moveClipboardPasteIntoInput({
      pastedText: EXPORTED_CHAT_PASTE,
      getInputText: () => inputText,
      setInputText,
      removeAttachment,
    });

    inputText = "Typing that happened during removal";
    expect(setInputText).not.toHaveBeenCalled();
    finishRemoval?.();
    await moving;

    expect(setInputText).toHaveBeenCalledWith(
      `Typing that happened during removal\n\n${EXPORTED_CHAT_PASTE}`,
    );
  });

  it("keeps the input untouched when the card cannot be removed", async () => {
    const setInputText = vi.fn();

    await expect(moveClipboardPasteIntoInput({
      pastedText: EXPORTED_CHAT_PASTE,
      getInputText: () => "Existing draft",
      setInputText,
      removeAttachment: async () => { throw new Error("remove failed"); },
    })).rejects.toThrow("remove failed");
    expect(setInputText).not.toHaveBeenCalled();
  });
});

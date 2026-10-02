import { describe, expect, it } from "vitest";
import { isProgressNoteLine, stripProgressNoteLines, stripProgressNoteLinesFromDraft } from "./progress-notes.js";

/**
 * What counts as a progress note in FINISHED text, and what is left when the
 * notes are taken out.
 *
 * The rules that matter are the ones about what must NOT go: a marker inside a
 * sentence, a line inside a fenced code block, and anything at all when there
 * is no note to remove.
 */

describe("a progress-note line", () => {
  it("is a line that starts with the marker, indented or not", () => {
    for (const line of ["[*] Checking your calendar", "  [*] Reading the file", "[*]Searching", "[*]", "\t[*] x"]) {
      expect(isProgressNoteLine(line), JSON.stringify(line)).toBe(true);
    }
  });

  it("is not a line that merely contains the marker, or a list that looks like one", () => {
    for (const line of [
      "The marker is [*] and it starts a line.",
      "- [*] is how a note starts",
      "[x] done",
      "[ ] todo",
      "[-] pending",
      "* [*]",
      "[**] bold?",
      "",
    ]) {
      expect(isProgressNoteLine(line), JSON.stringify(line)).toBe(false);
    }
  });
});

describe("taking the notes out of a finished reply", () => {
  it("removes whole note lines and leaves the prose as it was written", () => {
    const said = "[*] Checking the calendar\nYou are free on Tuesday.\n[*] Looking at Wednesday\nWednesday is full.";
    expect(stripProgressNoteLines(said)).toBe("You are free on Tuesday.\nWednesday is full.");
  });

  it("does not leave a double gap where a note stood between two blank lines", () => {
    const said = "First paragraph.\n\n[*] Working on the second\n\nSecond paragraph.";
    expect(stripProgressNoteLines(said)).toBe("First paragraph.\n\nSecond paragraph.");
  });

  it("answers the empty string for a reply that was only notes", () => {
    expect(stripProgressNoteLines("[*] Checking\n[*] Still checking\n")).toBe("");
    expect(stripProgressNoteLines("  [*] one note, no newline")).toBe("");
  });

  it("never touches the marker inside a sentence", () => {
    const said = "Start a line with [*] to write a progress note.\nLike this: `[*] Checking`.";
    expect(stripProgressNoteLines(said)).toBe(said);
  });

  it("never touches a line inside a fenced code block, with either fence", () => {
    for (const fence of ["```", "~~~"]) {
      const said = `Here is the file:\n${fence}md\n[*] this line is the file's own\n\n\n[*] and so is this\n${fence}\n[*] Done reading\nThat is all of it.`;
      expect(stripProgressNoteLines(said)).toBe(
        `Here is the file:\n${fence}md\n[*] this line is the file's own\n\n\n[*] and so is this\n${fence}\nThat is all of it.`,
      );
    }
  });

  it("is not sheltered by a stray backtick somewhere above it", () => {
    const said = "Run the `build step first.\n[*] Building\nThen the `test` step.";
    expect(stripProgressNoteLines(said)).toBe("Run the `build step first.\nThen the `test` step.");
  });

  it("keeps a last line that is only the start of a marker: finished text has nothing still arriving", () => {
    expect(stripProgressNoteLines("[*] Parsing\nThe array opens with\n[")).toBe("The array opens with\n[");
  });

  it("hands back the very same string when there is nothing to remove", () => {
    const said = "No notes here.\n\n\nThree newlines above, and they stay.";
    expect(stripProgressNoteLines(said)).toBe(said);
    // Even with the marker present, in a place where it is not a note.
    const mentioned = "The marker is [*].\n\n\nThree newlines above, and they stay.";
    expect(stripProgressNoteLines(mentioned)).toBe(mentioned);
  });
});

describe("taking the notes out of a draft, a reply still arriving", () => {
  it("shows nothing while the only line is a note, or the start of one", () => {
    for (const draft of ["[", "[*", "  [*", "[*] Chec", "[*] Checking\n["]) {
      expect(stripProgressNoteLinesFromDraft(draft), JSON.stringify(draft)).toBe("");
    }
  });

  it("holds back a last line that may be a marker arriving, and only that line", () => {
    expect(stripProgressNoteLinesFromDraft("The answer so far.\n[")).toBe("The answer so far.");
    expect(stripProgressNoteLinesFromDraft("[*] Checking\nThe ans")).toBe("The ans");
    // Not a marker: a bracket inside a sentence, or one that has become something else.
    for (const draft of ["The list opens with [", "[x", "[link", "[\nnext line"]) {
      expect(stripProgressNoteLinesFromDraft(draft), JSON.stringify(draft)).toBe(draft);
    }
  });

  it("never touches a code block, even one still open", () => {
    const open = "Here:\n```json\n[";
    expect(stripProgressNoteLinesFromDraft(open)).toBe(open);
    const notes = "Here:\n```\n[*] the file's own line\n";
    expect(stripProgressNoteLinesFromDraft(notes)).toBe(notes);
  });

  it("hands back the very same string when there is nothing to remove", () => {
    const said = "No notes here yet.\n\n";
    expect(stripProgressNoteLinesFromDraft(said)).toBe(said);
  });
});

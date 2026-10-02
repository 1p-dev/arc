// The progress-note grammar has two implementations with no import path between
// them: the ui's `splitProgressNotes` (ui/src/lib/progress-entries.ts), which
// decides what the web chat keeps out of an answer, and this package's
// `shared/text/progress-notes.ts`, which decides what is kept out of text that
// leaves the instance. If they drift, a line the local chat hides as a step
// arrives on another installation as a sentence, or a sentence the local chat
// shows never arrives at all.
//
// Shaped after a2a/contract.ui-parity.test.ts, including the computed path: the
// runtime's type-check must not follow an import out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  PROGRESS_NOTE_MARKER,
  isProgressNoteLine,
  stripProgressNoteLines,
  stripProgressNoteLinesFromDraft,
} from "./progress-notes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiLib = path.resolve(here, "..", "..", "..", "..", "ui", "src", "lib");

type UiProgress = {
  PROGRESS_NOTE_MARKER: string;
  splitProgressNotes: (raw: string) => { text: string; notes: string[]; trailingNote: string | null };
};

let ui: UiProgress;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ path.join(uiLib, "progress-entries.ts"))) as UiProgress;
});

/** Lines a model really writes, and the near misses around them. */
const LINES = [
  "[*] Checking your calendar",
  "  [*] Reading the file",
  "\t[*] tabbed",
  "[*]Searching without a space",
  "[*]",
  "[*]   ",
  "The marker is [*] in a sentence.",
  "- [*] a list item that mentions it",
  "[x] done",
  "[ ] todo",
  "[-] pending",
  "[!] failed",
  "[**] not the marker",
  "* [*]",
  "plain prose",
  "",
  "   ",
];

/** Finished replies with no fenced code and no half-arrived marker, where the two must agree. */
const REPLIES = [
  "[*] Checking the calendar\nYou are free on Tuesday.",
  "You are free on Tuesday.\n[*] Looking at Wednesday\nWednesday is full.",
  "First paragraph.\n\n[*] Working on the second\n\nSecond paragraph.",
  "[*] one\n[*] two\n[*] three",
  "[*] Checking\n\nThe answer, after a gap.",
  "The answer.\n\n[*] A note at the very end",
  "No notes at all.\n\nTwo paragraphs.",
  "Start a line with [*] to write a note.\n- [*] like so\nDone.",
];

describe("the progress-note grammar and the ui's copy agree", () => {
  it("loads the ui's module (control: the parity check has something to compare)", () => {
    expect(typeof ui.splitProgressNotes).toBe("function");
    // And the ui's splitter really does remove something, so an agreement
    // below is not two functions agreeing to do nothing.
    expect(ui.splitProgressNotes("[*] a note\nprose").text).toBe("prose");
  });

  it("names the same marker", () => {
    expect(PROGRESS_NOTE_MARKER).toBe(ui.PROGRESS_NOTE_MARKER);
  });

  it("calls the same lines notes", () => {
    for (const line of LINES) {
      // Followed by a prose line, so the ui's rule for a LAST line (a marker
      // that may still be arriving) is not what is being compared.
      const uiRemovedIt = !ui.splitProgressNotes(`${line}\nprose`).text.split("\n").includes(line);
      const blank = line.trim() === "";
      expect(isProgressNoteLine(line), JSON.stringify(line)).toBe(blank ? false : uiRemovedIt);
    }
  });

  it("leaves the same prose behind", () => {
    for (const reply of REPLIES) {
      expect(stripProgressNoteLines(reply).trim(), JSON.stringify(reply)).toBe(ui.splitProgressNotes(reply).text);
    }
  });

  it("differs in exactly the two ways the owner says, and no others", () => {
    // Finished text has nothing still arriving: a last line of `[` is prose.
    expect(ui.splitProgressNotes("The array opens with\n[").text).toBe("The array opens with");
    expect(stripProgressNoteLines("[*] x\nThe array opens with\n[")).toBe("The array opens with\n[");
    // Code that crosses must cross whole; the ui takes the line out of it.
    const fenced = "```\n[*] the file's own line\n```";
    expect(ui.splitProgressNotes(fenced).text).toBe("```\n```");
    expect(stripProgressNoteLines(fenced)).toBe(fenced);
  });

  it("reads a reply still arriving as the ui does, so a channel's draft never flashes a note", () => {
    // A channel's draft preview, like the ui, reads text that is still
    // arriving: a last line that is only the start of a marker is a note.
    for (const arriving of [
      "[",
      "[*",
      "  [*",
      "[*] Chec",
      "The answer so far.\n[",
      "The answer so far.\n[*",
      "[*] Checking\nThe ans",
      "First.\n\n[*] Working on the second\n\n[",
      "The list opens with [",
      "[x",
    ]) {
      expect(stripProgressNoteLinesFromDraft(arriving).trim(), JSON.stringify(arriving)).toBe(
        ui.splitProgressNotes(arriving).text,
      );
    }
  });
});

// The search indexer keeps an agent's progress notes out of what it indexes
// with a pinned copy of this module's finished-text reading
// (services/search-indexer/src/progress-notes.ts): it is built on its own and
// cannot import the runtime. If the two drift, search shows "[*] Checking..."
// lines the chat never shows as the answer, or drops prose the chat keeps.
//
// Shaped after progress-notes.ui-parity.test.ts, including the computed path:
// the runtime's type-check must not follow an import out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { PROGRESS_NOTE_MARKER, isProgressNoteLine, stripProgressNoteLines } from "./progress-notes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const indexerSrc = path.resolve(here, "..", "..", "..", "..", "services", "search-indexer", "src");

type IndexerProgress = {
  PROGRESS_NOTE_MARKER: string;
  isProgressNoteLine: (line: string) => boolean;
  stripProgressNoteLines: (text: string) => string;
};

let indexer: IndexerProgress;

beforeAll(async () => {
  indexer = (await import(/* @vite-ignore */ path.join(indexerSrc, "progress-notes.ts"))) as IndexerProgress;
});

const LINES = [
  "[*] Checking your calendar",
  "  [*] Reading the file",
  "\t[*] tabbed",
  "[*]Searching without a space",
  "[*]",
  "The marker is [*] in a sentence.",
  "- [*] a list item that mentions it",
  "[x] done",
  "[**] not the marker",
  "* [*]",
  "plain prose",
  "",
];

const REPLIES = [
  "[*] Checking whether the studio is free\nYou are free on Tuesday.",
  "You are free on Tuesday.\n[*] Looking at Wednesday\nWednesday is full.",
  "First paragraph.\n\n[*] Working on the second\n\nSecond paragraph.",
  "[*] one\n[*] two\n[*] three",
  "The answer.\n\n[*] A note at the very end",
  "No notes at all.\n\nTwo paragraphs.",
  "```\n[*] the file's own line\n```",
  "[*] before\n```ts\n[*] inside\n```\n[*] after\nprose",
  "~~~\n[*] tilde fence\n~~~\n[*] note",
  "```\n[*] an unclosed fence runs to the end",
  "[*] x\nThe array opens with\n[",
  "Inline `[*]` code stays.\n[*] a note",
];

describe("the search indexer's copy of the progress-note grammar agrees with the owner", () => {
  it("loads the indexer's module and it removes something (control)", () => {
    expect(indexer.stripProgressNoteLines("[*] a note\nprose")).toBe("prose");
  });

  it("names the same marker", () => {
    expect(indexer.PROGRESS_NOTE_MARKER).toBe(PROGRESS_NOTE_MARKER);
  });

  it("calls the same lines notes", () => {
    for (const line of LINES) {
      expect(indexer.isProgressNoteLine(line), JSON.stringify(line)).toBe(isProgressNoteLine(line));
    }
  });

  it("leaves the same text behind, fenced code included", () => {
    for (const reply of REPLIES) {
      expect(indexer.stripProgressNoteLines(reply), JSON.stringify(reply)).toBe(stripProgressNoteLines(reply));
    }
  });
});

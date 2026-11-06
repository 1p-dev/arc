/** @vitest-environment jsdom */
// The files the person took off a list, by card, round and list id (removed-files.ts). A list id is the card's
// component id, which the agent writes: one named after a property every object inherits (`toString`, `constructor`)
// read that inherited function back as the list's removals, and the card crashed.
import { beforeEach, describe, expect, it } from "vitest";
import { readRemovedFiles, writeRemovedFiles } from "./removed-files";

const UI_ID = "ui_removedfilesremoved";

beforeEach(() => window.sessionStorage.clear());

describe("the files taken off a list", () => {
  it.each(["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])(
    "reads none for a list named %s that took none off, and keeps its own when it does",
    (listId) => {
      expect(readRemovedFiles(UI_ID, 1, listId)).toEqual([]);
      writeRemovedFiles(UI_ID, 1, "files", ["outbox/q3.pdf"]);
      expect(readRemovedFiles(UI_ID, 1, listId)).toEqual([]);
      writeRemovedFiles(UI_ID, 1, listId, ["outbox/payroll.xlsx"]);
      expect(readRemovedFiles(UI_ID, 1, listId)).toEqual(["outbox/payroll.xlsx"]);
      expect(readRemovedFiles(UI_ID, 1, "files")).toEqual(["outbox/q3.pdf"]);
    },
  );

  it("reads none from a stored entry that is not a list of paths", () => {
    window.sessionStorage.setItem(`uc-files:${UI_ID}:1`, JSON.stringify({ files: "outbox/q3.pdf", other: [1, "a.pdf"] }));
    expect(readRemovedFiles(UI_ID, 1, "files")).toEqual([]);
    expect(readRemovedFiles(UI_ID, 1, "other")).toEqual(["a.pdf"]);
  });

  it("keeps each card and round apart", () => {
    writeRemovedFiles(UI_ID, 1, "files", ["outbox/q3.pdf"]);
    expect(readRemovedFiles(UI_ID, 2, "files")).toEqual([]);
    expect(readRemovedFiles("ui_anothercardanother1", 1, "files")).toEqual([]);
  });
});

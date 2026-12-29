/**
 * An arc's own decisions, as it writes them. The synthetic fixture covers both hex-named decision files with bold
 * fields and prose-only decisions with no bold fields and no hex id (`D-1125-<slug>.md`). Every one must show, and so
 * must one in the repo's top `decisions/` folder.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fixture from "./fixtures/arc-example-decisions.json" with { type: "json" };
import { dedupeById } from "./order.js";
import { parseRecord, plainText, type ParsedRecord, recordIdOfFile } from "./parse.js";
import { tempDir, withRoot, write } from "./records.test-helpers.js";
import { RECORD_FILE_MAX_BYTES, readRecordFiles } from "./walk.js";

const ARC = "arc-abcdef012345";
const files = fixture.files as Record<string, string>;
let root: string;

const PROSE_MTIME = new Date("2025-11-25T12:00:00Z");

beforeEach(() => {
  root = tempDir("arc-records-decisions-");
  for (const [name, text] of Object.entries(files)) {
    const filePath = path.join(root, ARC, "decisions", name);
    write(filePath, text);
    if (name === "D-1125-restart-safeguard-release.md") {
      fs.utimesSync(filePath, PROSE_MTIME, PROSE_MTIME);
    }
  }
  // An arc-wide decision at the repo's top, written as the arc's own are.
  write(path.join(root, "decisions", "D-1125-arc-wide-example.md"), files["D-1125-restart-safeguard-release.md"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function readAll(): Promise<{ items: ParsedRecord[]; truncated: boolean }> {
  const items: ParsedRecord[] = [];
  const read = await withRoot(root, async (folder) =>
    readRecordFiles(folder, (file) => {
      const item = parseRecord(file);
      if (item) {
        items.push(item);
      }
    }),
  );
  return { items, truncated: read.truncated };
}

const headingOf = (text: string) => plainText((text.split("\n").find((line) => line.startsWith("# ")) ?? "").slice(2));

describe("an arc's own decision files all show", () => {
  it("reads every one of this arc's decisions, each titled by its heading", async () => {
    const { items, truncated } = await readAll();
    expect(truncated).toBe(false);
    const fromArc = items.filter((item) => item.division === ARC);
    expect(fromArc).toHaveLength(Object.keys(files).length);
    for (const [name, text] of Object.entries(files)) {
      const item = fromArc.find((each) => each.file === `${ARC}/decisions/${name}`);
      expect(item, name).toBeDefined();
      expect(item?.title.startsWith(headingOf(text).slice(0, 40)), name).toBe(true);
    }
  });

  it("names a prose decision by its whole file name, takes its file-name day, and guesses no owner from its prose", async () => {
    const { items } = await readAll();
    const prose = items.find((item) => item.file === `${ARC}/decisions/D-1125-restart-safeguard-release.md`);
    expect(prose).toMatchObject({
      id: "D-1125-restart-safeguard-release",
      kind: "decision",
      title: "Who can release a worker paused by the restart-loop safeguard",
      owner: null,
    });
    expect(prose?.date).toBe("2025-11-25");
    expect(prose?.summary.startsWith("Decided by the operator")).toBe(true);
  });

  it("keeps the short id of a hex-named decision, the form Replaces lines link by", () => {
    expect(
      recordIdOfFile("decision", "D-0253de06be8c-idle-compaction-is-off-on-managers-until-it-is-account-aware.md"),
    ).toBe("D-0253de06be8c");
    expect(recordIdOfFile("decision", "D-1125-job-origin-one-hop.md")).toBe("D-1125-job-origin-one-hop");
  });

  it("takes a Date field when the file has one", async () => {
    const { items } = await readAll();
    expect(items.find((item) => item.id === "D-00d37b5f7ce9")?.date).toBe("2026-09-02");
  });

  it("reads the arc's own decisions at the repo's top, with no division", async () => {
    const { items } = await readAll();
    expect(items.find((item) => item.file === "decisions/D-1125-arc-wide-example.md")).toMatchObject({
      id: "D-1125-arc-wide-example",
      division: "",
    });
  });

  it("reads the arc's top decisions/ first, so the caps leave out a division's records before them", async () => {
    const { items } = await readAll();
    expect(items[0]?.file).toBe("decisions/D-1125-arc-wide-example.md");
  });

  it("says it left something out when a top decision is over the file cap, though the divisions are read after", async () => {
    write(path.join(root, "decisions", "D-1125-too-big.md"), "x".repeat(RECORD_FILE_MAX_BYTES + 1));
    const { items, truncated } = await readAll();
    expect(truncated).toBe(true);
    expect(items.some((item) => item.file === "decisions/D-1125-too-big.md")).toBe(false);
    expect(items.some((item) => item.division === ARC)).toBe(true);
  });

  it("keeps decisions of one day apart when their names start with the date", async () => {
    for (const name of ["D-251125-one.md", "D-251125-two.md"]) {
      write(path.join(root, "decisions", name), "# A day's decision\n");
    }
    const ids = dedupeById((await readAll()).items)
      .filter((item) => item.file.startsWith("decisions/D-251125"))
      .map((item) => item.id);
    expect(ids.toSorted()).toEqual(["D-251125-one", "D-251125-two"]);
  });

  it("is no decision for a name that is not D-<something>.md", () => {
    for (const name of ["D-.md", "D-x.txt", "notes.md", "D-a b.md", "d-lower.md"]) {
      expect(recordIdOfFile("decision", name), name).toBeNull();
    }
  });
});

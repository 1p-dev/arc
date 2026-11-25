import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { DIVISION, makeCheckout, TASK_OPEN, tempDir, withRoot, write } from "./records.test-helpers.js";
import { RECORD_FILE_MAX_BYTES, type RecordFile, readRecordFiles } from "./walk.js";

/**
 * The record walk never drops a record without saying so: a file it left out
 * (too big, a second name for a file, swapped under the read) makes the answer
 * `truncated`. A file that is simply gone (a pull deleted it between the
 * listing and the read) is not an omission and does not fail the walk.
 */

const REAL = `${DIVISION}/tasks/T-38349ddb27c2-real.md`;

let root: string;
let checkout: string;
let outside: string;

async function collect(folder: TreeFolder) {
  const files: RecordFile[] = [];
  const { truncated } = await readRecordFiles(folder, (file) => files.push(file));
  return { files: files.map((file) => file.file), truncated };
}

const readAll = () => withRoot(checkout, collect);

beforeEach(() => {
  root = tempDir("arc-records-omit-");
  checkout = makeCheckout(path.join(root, "arc-arc"), { files: {} });
  write(path.join(checkout, DIVISION, "tasks", "T-38349ddb27c2-real.md"), TASK_OPEN);
  outside = write(path.join(tempDir("arc-records-outside-"), "secret.txt"), "not a record");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(outside), { recursive: true, force: true });
});

/** A collector over the held folder, wrapped so that `act` runs right after the walk looks at the file `target`. */
function afterLookAt(target: string, act: () => void) {
  const wrap = (folder: TreeFolder): TreeFolder => ({
    ...folder,
    lstat: async (name) => {
      const seen = await folder.lstat(name);
      if (name.toString() === path.basename(target) && seen.isFile()) {
        act();
      }
      return seen;
    },
    open: async (name, seen) => {
      const sub = await folder.open(name, seen);
      return sub ? wrap(sub) : sub;
    },
  });
  return (folder: TreeFolder) => collect(wrap(folder));
}

describe("a record left out for size, a second name or a swap makes the answer truncated", () => {
  it("answers truncated false when nothing was left out", async () => {
    expect(await readAll()).toEqual({ files: [REAL], truncated: false });
  });

  it("answers truncated for a file over the cap", async () => {
    write(path.join(checkout, DIVISION, "tasks", "T-ffffffffffff-big.md"), "x".repeat(RECORD_FILE_MAX_BYTES + 1));
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it("answers truncated for a file that has a second name", async () => {
    fs.linkSync(outside, path.join(checkout, DIVISION, "tasks", "T-cccccccccccc-hardlink.md"));
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it("answers truncated for a file swapped for a link after the walk looked at it", async () => {
    const target = path.join(checkout, DIVISION, "tasks", "T-38349ddb27c2-real.md");
    const swapped = afterLookAt(target, () => {
      fs.rmSync(target);
      fs.symlinkSync(outside, target);
    });
    expect(await withRoot(checkout, swapped)).toEqual({ files: [], truncated: true });
  });
});

describe("a file deleted during the read is skipped, not a failure", () => {
  it("skips a record that a pull deleted between the listing and the open, and reads the rest", async () => {
    write(path.join(checkout, DIVISION, "tasks", "T-111111111111-going.md"), "# Going\n");
    const target = path.join(checkout, DIVISION, "tasks", "T-111111111111-going.md");
    const vanishing = afterLookAt(target, () => fs.rmSync(target));
    expect(await withRoot(checkout, vanishing)).toEqual({ files: [REAL], truncated: false });
  });
});

describe("only plain division folders are read", () => {
  const taskIn = (division: string, id: string) => {
    write(path.join(checkout, division, "tasks", `T-${id}-x.md`), `# In ${division.length}\n`);
  };

  it.each([
    ["a name an object already has", "constructor"],
    ["__proto__", "__proto__"],
    ["a name with a space", "arc ui"],
    ["a name with a bidi override", "arc-\u202egpj"],
    ["a name with an escape", "arc-\u001b[2J"],
    ["a name that starts with a dash", "-arc"],
    ["a name past 80 characters", `arc-${"a".repeat(80)}`],
  ])("skips a division folder named %s", async (_what, division) => {
    taskIn(division, "222222222222");
    taskIn("arc-000000000000", "333333333333");
    const read = await readAll();
    expect(read.files).toEqual([REAL, "arc-000000000000/tasks/T-333333333333-x.md"].toSorted());
    expect(read.truncated).toBe(false);
  });

  it("skips a record file whose name carries a character that reorders it", async () => {
    write(path.join(checkout, DIVISION, "tasks", "T-444444444444-\u202egpj.md"), "# Hidden\n");
    expect(await readAll()).toEqual({ files: [REAL], truncated: false });
  });
});

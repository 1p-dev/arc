import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { DIVISION, makeCheckout, TASK_OPEN, tempDir, withRoot, write } from "./records.test-helpers.js";
import { LIST_NAMES_MAX, RECORD_FILE_MAX_BYTES, type RecordFile, readCheckoutFacts, readRecordFiles } from "./walk.js";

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
  checkout = makeCheckout(path.join(root, "example-plan-repo"), { files: {} });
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
    taskIn("arc-ui-abcdef012345", "333333333333");
    const read = await readAll();
    expect(read.files).toEqual([REAL, "arc-ui-abcdef012345/tasks/T-333333333333-x.md"].toSorted());
    expect(read.truncated).toBe(false);
  });

  it("skips a record file whose name carries a character that reorders it", async () => {
    write(path.join(checkout, DIVISION, "tasks", "T-444444444444-\u202egpj.md"), "# Hidden\n");
    expect(await readAll()).toEqual({ files: [REAL], truncated: false });
  });
});

describe("whatever the walk could not read makes the answer truncated", () => {
  const notRoot = process.getuid?.() === 0;
  const taskIn = (division: string, kind = "tasks", id = "222222222222") =>
    write(path.join(checkout, division, kind, `T-${id}-x.md`), "# In a folder\n");

  it("a division folder that is a link to a folder", async () => {
    const elsewhere = path.join(path.dirname(outside), "planted");
    write(path.join(elsewhere, "tasks", "T-222222222222-x.md"), "# planted\n");
    fs.symlinkSync(elsewhere, path.join(checkout, "arc-linked-000000000000"));
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it("a tasks folder that is a link to a folder", async () => {
    const elsewhere = path.join(path.dirname(outside), "planted");
    write(path.join(elsewhere, "T-222222222222-x.md"), "# planted\n");
    fs.mkdirSync(path.join(checkout, "arc-ui-abcdef012345"));
    fs.symlinkSync(elsewhere, path.join(checkout, "arc-ui-abcdef012345", "tasks"));
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it("a record file that is a link", async () => {
    fs.symlinkSync(outside, path.join(checkout, DIVISION, "tasks", "T-bbbbbbbbbbbb-link.md"));
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it("a record file that is a FIFO, without waiting on it", async () => {
    execFileSync("mkfifo", [path.join(checkout, DIVISION, "tasks", "T-bbbbbbbbbbbb-fifo.md")]);
    expect(await readAll()).toEqual({ files: [REAL], truncated: true });
  });

  it.skipIf(notRoot)("a division folder with no permission to open", async () => {
    const locked = path.join(checkout, "arc-locked-000000000000");
    taskIn("arc-locked-000000000000");
    fs.chmodSync(locked, 0o000);
    try {
      expect(await readAll()).toEqual({ files: [REAL], truncated: true });
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });

  it.skipIf(notRoot)("a tasks folder that opens but whose names cannot be looked at (mode 0444)", async () => {
    taskIn("arc-readable-000000000000");
    const tasks = path.join(checkout, "arc-readable-000000000000", "tasks");
    fs.chmodSync(tasks, 0o444);
    try {
      expect(await readAll()).toEqual({ files: [REAL], truncated: true });
    } finally {
      fs.chmodSync(tasks, 0o755);
    }
  });

  it.skipIf(notRoot)("a record file with no read permission", async () => {
    const locked = path.join(checkout, DIVISION, "tasks", "T-bbbbbbbbbbbb-locked.md");
    write(locked, "# locked\n");
    fs.chmodSync(locked, 0o000);
    try {
      expect(await readAll()).toEqual({ files: [REAL], truncated: true });
    } finally {
      fs.chmodSync(locked, 0o644);
    }
  });

  it("not a plain file named like a division, which is nothing the walk missed", async () => {
    write(path.join(checkout, "README.md"), "# not a division\n");
    write(path.join(checkout, DIVISION, "tasks.md"), "# not a folder\n");
    expect(await readAll()).toEqual({ files: [REAL], truncated: false });
  });

  it("a folder with more names than the walk lists is read up to the cap, and says so", async () => {
    const names = Array.from(
      { length: LIST_NAMES_MAX + 20_000 },
      (_, i) => `T-${i.toString(16).padStart(12, "0")}-x.md`,
    );
    let looked = 0;
    const flooded = (folder: TreeFolder, name = ""): TreeFolder => ({
      ...folder,
      list: async () => (name === "tasks" ? names.map((entry) => Buffer.from(entry)) : folder.list()),
      lstat: async (entry) => {
        if (name === "tasks") {
          looked += 1;
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return folder.lstat(entry);
      },
      open: async (entry, seen) => {
        const sub = await folder.open(entry, seen);
        return sub ? flooded(sub, entry.toString()) : sub;
      },
    });
    const read = await withRoot(checkout, (folder) => collect(flooded(folder)));
    expect(read.truncated).toBe(true);
    expect(looked).toBeLessThanOrEqual(LIST_NAMES_MAX);
  });
});

describe("a checkout's .git that cannot be read in full is not a failure", () => {
  it.skipIf(process.getuid?.() === 0)(
    "a .git folder that opens but whose files cannot be looked at (mode 0400)",
    async () => {
      fs.chmodSync(path.join(checkout, ".git"), 0o400);
      try {
        expect(await withRoot(checkout, (folder) => readCheckoutFacts(folder))).toBeNull();
      } finally {
        fs.chmodSync(path.join(checkout, ".git"), 0o755);
      }
    },
  );

  it("a HEAD naming a ref whose file name is too long for the system", async () => {
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/${"a".repeat(300)}\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts).toMatchObject({ origin: { owner: "example-org", repo: "arc-records" }, head: null });
  });
});

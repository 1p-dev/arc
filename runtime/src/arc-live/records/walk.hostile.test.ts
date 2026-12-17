import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import { ARC_ARC, DIVISION, makeCheckout, TASK_OPEN, tempDir, write } from "./records.test-helpers.js";
import { findCheckout, RECORD_FILE_MAX_BYTES, type RecordFile, readCheckoutFacts, readRecordFiles } from "./walk.js";

/**
 * Trust's condition (a): every record file and folder the walk returns is
 * looked at without following it and read through the folder that holds it,
 * so a link inside the checkout, a hard link, or a file swapped for a link
 * after the look never leads the read out of the checkout.
 */

const CONFIG_TEXT = '{ "gateway": { "auth": { "token": "the-gateway-token-in-1p-json" } } }';

let root: string;
let checkout: string;
let stateDir: string;
let configFile: string;

async function withRoot<T>(dir: string, use: (folder: TreeFolder) => Promise<T>): Promise<T> {
  const pin = pinContainedDirectorySync(dir, dir);
  try {
    return await use(await holdPinnedFolder(pin));
  } finally {
    pin.close();
  }
}

async function collect(folder: TreeFolder) {
  const files: RecordFile[] = [];
  const { truncated } = await readRecordFiles(folder, (file) => files.push(file));
  return { files, truncated };
}

const readAll = (dir: string) => withRoot(dir, collect);
const names = (files: Array<{ file: string }>) => files.map((file) => file.file);

beforeEach(() => {
  root = tempDir("arc-records-walk-");
  checkout = makeCheckout(path.join(root, "example-plan-repo"), { files: {} });
  write(path.join(checkout, DIVISION, "tasks", "T-38349ddb27c2-real.md"), TASK_OPEN);
  stateDir = tempDir("arc-records-state-");
  configFile = write(path.join(stateDir, "1p.json"), CONFIG_TEXT);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the record walk refuses links and shared files", () => {
  it("never reads a T- file symlinked at 1p.json", async () => {
    fs.symlinkSync(configFile, path.join(checkout, DIVISION, "tasks", "T-bbbbbbbbbbbb-config.md"));
    const read = await readAll(checkout);
    expect(names(read.files)).toEqual([`${DIVISION}/tasks/T-38349ddb27c2-real.md`]);
    expect(JSON.stringify(read)).not.toContain("the-gateway-token-in-1p-json");
  });

  it("never reads a T- file hard-linked to a file outside", async () => {
    fs.linkSync(configFile, path.join(checkout, DIVISION, "tasks", "T-cccccccccccc-hardlink.md"));
    const read = await readAll(checkout);
    expect(names(read.files)).toEqual([`${DIVISION}/tasks/T-38349ddb27c2-real.md`]);
    expect(JSON.stringify(read)).not.toContain("the-gateway-token-in-1p-json");
  });

  it("never follows a tasks folder or a division folder that is a link", async () => {
    const outside = path.join(stateDir, "planted");
    write(path.join(outside, "tasks", "T-dddddddddddd-planted.md"), "# planted\n");
    write(path.join(outside, "T-eeeeeeeeeeee-planted.md"), "# planted\n");
    fs.symlinkSync(outside, path.join(checkout, "arc-planted-000000000000"));
    fs.mkdirSync(path.join(checkout, "arc-ui-abcdef012345"));
    fs.symlinkSync(outside, path.join(checkout, "arc-ui-abcdef012345", "tasks"));
    const read = await readAll(checkout);
    expect(names(read.files)).toEqual([`${DIVISION}/tasks/T-38349ddb27c2-real.md`]);
  });

  it("reads only record files, each no larger than the cap", async () => {
    write(path.join(checkout, DIVISION, "tasks", "T-ffffffffffff-big.md"), "x".repeat(RECORD_FILE_MAX_BYTES + 1));
    write(path.join(checkout, DIVISION, "tasks", "notes.md"), "# not a record\n");
    write(path.join(checkout, DIVISION, "tasks", "T-38349ddb27c2-real.md.bak"), "# not a record\n");
    write(path.join(checkout, DIVISION, "plans", "T-111111111111-misplaced.md"), "# not in tasks/\n");
    const read = await readAll(checkout);
    expect(names(read.files)).toEqual([`${DIVISION}/tasks/T-38349ddb27c2-real.md`]);
  });

  it("skips a record file swapped for a link to 1p.json after the walk looked at it", async () => {
    const target = path.join(checkout, DIVISION, "tasks", "T-38349ddb27c2-real.md");
    const swapping = (folder: TreeFolder): TreeFolder => ({
      ...folder,
      lstat: async (name) => {
        const seen = await folder.lstat(name);
        if (name.toString() === path.basename(target) && seen.isFile()) {
          fs.rmSync(target);
          fs.symlinkSync(configFile, target);
        }
        return seen;
      },
      open: async (name, seen) => {
        const sub = await folder.open(name, seen);
        return sub ? swapping(sub) : sub;
      },
    });
    const read = await withRoot(checkout, (folder) => collect(swapping(folder)));
    expect(read.files).toEqual([]);
    expect(JSON.stringify(read)).not.toContain("the-gateway-token-in-1p-json");
  });
});

describe("the record walk keeps going past what it cannot read", () => {
  it.skipIf(process.getuid?.() === 0)("skips a folder it has no permission to open, and reads the rest", async () => {
    const locked = path.join(checkout, "arc-locked-000000000000");
    write(path.join(locked, "tasks", "T-222222222222-locked.md"), "# locked\n");
    fs.chmodSync(locked, 0o000);
    try {
      const read = await readAll(checkout);
      expect(names(read.files)).toEqual([`${DIVISION}/tasks/T-38349ddb27c2-real.md`]);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  });
});

describe("finding the checkout never goes through a link", () => {
  it("finds the checkout by its origin's owner and repo", async () => {
    const found = await withRoot(root, async (folder) => {
      const hit = await findCheckout(folder, [ARC_ARC], root);
      await hit?.folder.close();
      return hit && { path: hit.path, facts: hit.facts };
    });
    expect(found).toMatchObject({
      path: checkout,
      facts: { origin: { owner: "example-org", repo: "arc-records" }, head: "a".repeat(40) },
    });
  });

  it("does not take a checkout reached through a link", async () => {
    const outside = makeCheckout(path.join(stateDir, "elsewhere"));
    fs.rmSync(checkout, { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(root, "example-plan-repo"));
    expect(await withRoot(root, (folder) => findCheckout(folder, [ARC_ARC], root))).toBeNull();
  });

  it("does not take a .git that is a link or a gitdir file", async () => {
    const realGit = path.join(stateDir, "git");
    fs.renameSync(path.join(checkout, ".git"), realGit);
    fs.symlinkSync(realGit, path.join(checkout, ".git"));
    expect(await withRoot(checkout, (folder) => readCheckoutFacts(folder))).toBeNull();
    fs.rmSync(path.join(checkout, ".git"));
    fs.writeFileSync(path.join(checkout, ".git"), `gitdir: ${realGit}\n`);
    expect(await withRoot(checkout, (folder) => readCheckoutFacts(folder))).toBeNull();
  });

  it("does not follow a HEAD that names a ref folders deep", async () => {
    const deep = Array.from({ length: 40 }, () => "a").join("/");
    fs.writeFileSync(path.join(checkout, ".git", "HEAD"), `ref: refs/heads/${deep}\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts).toMatchObject({ origin: { owner: "example-org", repo: "arc-records" }, head: null });
  });

  it("reads HEAD from packed-refs when the branch has no loose ref", async () => {
    fs.rmSync(path.join(checkout, ".git", "refs", "heads", "main"));
    write(path.join(checkout, ".git", "packed-refs"), `# pack-refs with: peeled\n${"c".repeat(40)} refs/heads/main\n`);
    const facts = await withRoot(checkout, (folder) => readCheckoutFacts(folder));
    expect(facts?.head).toBe("c".repeat(40));
  });
});

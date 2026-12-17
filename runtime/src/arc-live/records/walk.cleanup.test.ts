import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { ARC_ARC, makeCheckout, tempDir, withRoot } from "./records.test-helpers.js";
import { findCheckout } from "./walk.js";

/**
 * Every folder the checkout search holds open is closed again, whatever
 * happens on the way: a folder is a file descriptor, and one dropped without
 * a close is closed by the garbage collector with a deprecation warning that
 * a later Node turns into a crash.
 */

let root: string;

beforeEach(() => {
  root = tempDir("arc-records-cleanup-");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

type Ledger = { opened: number; closed: number };

/** `folder` as a walk sees it, counting every folder opened below it and every one closed. `fail` names a folder whose listing throws. */
function counting(folder: TreeFolder, ledger: Ledger, fail: string, name = ""): TreeFolder {
  return {
    ...folder,
    list: async () => {
      if (name === fail) {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return folder.list();
    },
    open: async (entry, seen) => {
      const sub = await folder.open(entry, seen);
      if (!sub) {
        return sub;
      }
      ledger.opened += 1;
      const wrapped = counting(sub, ledger, fail, entry.toString());
      return {
        ...wrapped,
        close: async () => {
          ledger.closed += 1;
          await sub.close();
        },
      };
    },
  };
}

describe("a search that fails closes every folder it holds", () => {
  it("closes the checkout it found when a later folder cannot be listed", async () => {
    makeCheckout(path.join(root, "a", "example-plan-repo"), { files: {} });
    fs.mkdirSync(path.join(root, "b"));
    const ledger: Ledger = { opened: 0, closed: 0 };
    await expect(
      withRoot(root, (folder) => findCheckout(counting(folder, ledger, "b"), [ARC_ARC], root)),
    ).rejects.toThrow("EIO");
    expect(ledger.opened).toBeGreaterThan(0);
    expect(ledger.closed).toBe(ledger.opened);
  });

  it("closes every folder but the one it answers when it succeeds", async () => {
    makeCheckout(path.join(root, "a", "example-plan-repo"), { files: {} });
    fs.mkdirSync(path.join(root, "b"));
    const ledger: Ledger = { opened: 0, closed: 0 };
    const found = await withRoot(root, (folder) => findCheckout(counting(folder, ledger, "none"), [ARC_ARC], root));
    expect(found?.path).toBe(path.join(root, "a", "example-plan-repo"));
    expect(ledger.closed).toBe(ledger.opened - 1);
    await found?.folder.close();
  });
});

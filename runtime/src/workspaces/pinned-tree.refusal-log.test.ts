import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { pinContainedDirectorySync } from "./pinned-fs.js";
import { TREE_CHANGED_EVENT } from "./pinned-tree-folders.js";
import { removePinnedTree } from "./pinned-tree.js";

/**
 * A walk that refuses because an entry changed under it (most likely a link swapped in mid-delete, #151) says so once,
 * through the subsystem logger, with a stable event name and no path or name in the line. The capture is the logger's
 * own transport (`registerLogTransport`), registered before anything here logs, and the healthy delete is shown to
 * log nothing first, so an empty capture cannot pass for a clean one.
 */

const hook = vi.hoisted(() => ({ before: undefined as undefined | ((op: string, target: string) => void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = ((...args: Parameters<typeof actual.readdir>) => {
    hook.before?.("readdir", String(args[0]));
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  return { ...actual, readdir, default: { ...actual, readdir } };
});

const records: string[] = [];
let unregister = () => {};
let logDirectory = "";
let root = "";

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-tree-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregister();
  setLoggerOverride(null);
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
  hook.before = undefined;
  root = fs.realpathSync(fs.mkdtempSync(path.join(logDirectory, "tree-")));
  fs.mkdirSync(path.join(root, "tree", "child-secret-name"), { recursive: true });
  fs.writeFileSync(path.join(root, "tree", "child-secret-name", "victim.txt"), "inside");
  fs.mkdirSync(path.join(root, "outside"));
});

const refusals = () => records.filter((record) => record.includes(`evt=${TREE_CHANGED_EVENT}`));

describe("a refused swap is logged once", () => {
  it.skipIf(process.platform !== "linux")("logs nothing for a delete that went as asked", async () => {
    const pin = pinContainedDirectorySync(root, root);
    try {
      await removePinnedTree(pin, ["tree"]);
    } finally {
      pin.close();
    }
    expect(refusals()).toEqual([]);
  });

  it.skipIf(process.platform !== "linux")("logs one line naming the walk and no path when a swap refuses", async () => {
    const child = path.join(root, "tree", "child-secret-name");
    let swapped = false;
    hook.before = (op, at) => {
      if (!swapped && op === "readdir" && at.startsWith("/proc/self/fd/") && fs.readlinkSync(at) === child) {
        swapped = true;
        fs.renameSync(child, `${child}.orig`);
        fs.symlinkSync(path.join(root, "outside"), child);
      }
    };
    const pin = pinContainedDirectorySync(root, root);
    try {
      await expect(removePinnedTree(pin, ["tree"])).rejects.toThrow("workspace_directory_changed");
    } finally {
      pin.close();
    }
    expect(swapped).toBe(true);
    const lines = refusals();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("op=remove walk=held");
    expect(lines[0]).not.toContain(root);
    expect(lines[0]).not.toContain("child-secret-name");
  });
});

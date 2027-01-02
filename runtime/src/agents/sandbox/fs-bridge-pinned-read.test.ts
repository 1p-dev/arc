import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SANDBOX_PINNED_READ_SCRIPT } from "./fs-bridge-pinned-read.js";

/**
 * The pinned read helper reads exactly the path it is given and refuses a link
 * anywhere on it, so a link planted or swapped in by code running in the jail
 * cannot redirect a read the guard already judged (A4 review, round 2). Run as
 * the remote bridge runs it: the shell script, the helper on fd 3.
 */
describe("the pinned read helper", () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pinned-read-")));
    fs.mkdirSync(path.join(root, "media", "inbound", "own"), { recursive: true });
    fs.mkdirSync(path.join(root, "media", "inbound", "other"), { recursive: true });
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, "media", "inbound", "own", "receipt.txt"), "own receipt");
    fs.writeFileSync(path.join(root, "media", "inbound", "other", "secret.txt"), "the other chat's secret");
    fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(...args: string[]) {
    return runWith({}, ...args);
  }

  function runWith(env: Record<string, string>, ...args: string[]) {
    const result = spawnSync("/bin/sh", ["-c", SANDBOX_PINNED_READ_SCRIPT, "pinned-read", ...args], {
      env: { ...process.env, ...env },
      timeout: 10_000,
    });
    return {
      code: result.status,
      signal: result.signal,
      out: result.stdout.toString("utf8"),
      bytes: result.stdout,
      err: result.stderr.toString("utf8"),
    };
  }

  it("reads a regular file, a range of it and its stat", () => {
    expect(run("read", root, "media/inbound/own/receipt.txt")).toMatchObject({ code: 0, out: "own receipt" });
    expect(run("read-range", root, "media/inbound/own/receipt.txt", "4", "3")).toMatchObject({ code: 0, out: "rec" });
    expect(run("stat", root, "media/inbound/own/receipt.txt").out).toMatch(/^regular file\|11\|\d+\n$/);
    expect(run("stat", root, "media/inbound/own").out).toMatch(/^directory\|/);
    expect(run("stat", root, "media/inbound/own/nothing.txt").out).toBe("missing\n");
  });

  it.each([
    [
      "a link as the file",
      "media/inbound/own/link.txt",
      () => fs.symlinkSync("../other/secret.txt", path.join(root, "media/inbound/own/link.txt")),
    ],
    [
      "a link as a directory on the way",
      "media/inbound/own/peek/secret.txt",
      () => fs.symlinkSync("../other", path.join(root, "media/inbound/own/peek")),
    ],
    [
      "a hard link to another chat's file",
      "media/inbound/own/copy.txt",
      () =>
        fs.linkSync(path.join(root, "media/inbound/other/secret.txt"), path.join(root, "media/inbound/own/copy.txt")),
    ],
  ])("refuses %s", (_label, rel, plant) => {
    plant();

    for (const result of [run("read", root, rel), run("read-range", root, rel, "0", "64")]) {
      expect(result.code).not.toBe(0);
      expect(result.out).not.toContain("secret");
    }
  });

  it("refuses a root that is itself a link", () => {
    fs.symlinkSync(path.join(root, "media", "inbound", "other"), path.join(os.tmpdir(), `${path.basename(root)}-link`));
    const linkedRoot = path.join(os.tmpdir(), `${path.basename(root)}-link`);
    try {
      expect(run("read", linkedRoot, "secret.txt").code).not.toBe(0);
    } finally {
      fs.rmSync(linkedRoot, { force: true });
    }
  });

  it("lists regular files without following links, skipping a top-level .git", () => {
    fs.symlinkSync("../other/secret.txt", path.join(root, "media/inbound/own/link.txt"));
    fs.symlinkSync(path.join(root, "media/inbound/other"), path.join(root, "peek"));

    const listed = run("list", root, ".", "100").out.trim().split("\n").toSorted();

    expect(listed).toEqual(["media/inbound/other/secret.txt", "media/inbound/own/receipt.txt"]);
    expect(run("list", root, "media/inbound/own", "100").out).toBe("receipt.txt\n");
    expect(run("list", root, "media/inbound/own", "0").out).toBe("");
    // Through a linked directory it lists nothing, as for any path it cannot open.
    expect(run("list", root, "peek", "100")).toMatchObject({ code: 0, out: "" });
  });

  it("skips pruned subtrees before counting toward the file limit", () => {
    const attachments = path.join(root, "attachments", "2026", "oct", "20");
    fs.mkdirSync(attachments, { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      fs.writeFileSync(path.join(attachments, `a-${i}.txt`), "x");
      fs.writeFileSync(path.join(root, "media", "inbound", "other", `o-${i}.txt`), "x");
    }
    fs.mkdirSync(path.join(root, "KNOWLEDGE"), { recursive: true });
    fs.writeFileSync(path.join(root, "KNOWLEDGE", "hours.md"), "open");

    const prune = JSON.stringify({
      skipDirs: ["attachments"],
      keepOnlyChildAt: [{ segments: ["media", "inbound"], keepChild: "own" }],
    });
    const listed = run("list", root, ".", "5", prune).out.trim().split("\n").toSorted();

    expect(listed).toEqual(["KNOWLEDGE/hours.md", "media/inbound/own/receipt.txt"]);
  });

  /**
   * The walk it replaced (`find … 2>/dev/null` with failure allowed) skipped
   * what it could not read; one such entry anywhere must not blind a whole
   * listing (A4 review, round 3).
   */
  describe("is as forgiving as the find walk it replaced", () => {
    it.runIf(process.getuid?.() !== 0)("skips a directory it cannot read and lists the rest", () => {
      const locked = path.join(root, "media", "inbound", "locked");
      fs.mkdirSync(locked);
      fs.writeFileSync(path.join(locked, "inside.txt"), "x");
      fs.chmodSync(locked, 0o000);
      try {
        const result = run("list", root, "media/inbound", "100");

        expect(result.code).toBe(0);
        expect(result.out.trim().split("\n").toSorted()).toEqual(["other/secret.txt", "own/receipt.txt"]);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });

    it("walks a very deep tree without failing, listing what lies within the depth it walks", () => {
      const deep = path.join(root, "deep", ...Array.from({ length: 1000 }, () => "d"));
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(path.join(deep, "bottom.txt"), "x");
      fs.writeFileSync(path.join(root, "deep", "top.txt"), "x");

      const result = run("list", root, "deep", "100");

      expect(result.code).toBe(0);
      expect(result.out).toBe("top.txt\n");
    });

    it("lists a name that is not UTF-8 as its bytes, whatever the output encoding", () => {
      const name = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // "caf\xe9.txt"
      fs.writeFileSync(Buffer.concat([Buffer.from(`${path.join(root, "media", "inbound", "own")}/`), name]), "x");

      const result = runWith(
        { PYTHONIOENCODING: "utf-8:strict", LC_ALL: "C.UTF-8" },
        "list",
        root,
        "media/inbound/own",
        "100",
      );

      expect(result.code).toBe(0);
      expect(result.bytes.includes(Buffer.concat([name, Buffer.from("\n")]))).toBe(true);
      expect(result.out).toContain("receipt.txt\n");
    });

    it("lists nothing for a path that is a file", () => {
      expect(run("list", root, "media/inbound/own/receipt.txt", "100")).toMatchObject({ code: 0, out: "" });
    });

    it("answers missing for a stat through a file", () => {
      expect(run("stat", root, "media/inbound/own/receipt.txt/x")).toMatchObject({ code: 0, out: "missing\n" });
    });
  });

  describe("cannot be steered or stalled from inside the jail", () => {
    it("ignores the Python environment of whoever runs it", () => {
      const hook = path.join(root, "..", `${path.basename(root)}-hook`);
      fs.mkdirSync(hook, { recursive: true });
      const marker = path.join(hook, "ran");
      fs.writeFileSync(path.join(hook, "sitecustomize.py"), `open(${JSON.stringify(marker)}, "w").write("x")\n`);
      try {
        const result = runWith({ PYTHONPATH: hook }, "read", root, "media/inbound/own/receipt.txt");

        expect(result).toMatchObject({ code: 0, out: "own receipt" });
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(hook, { recursive: true, force: true });
      }
    });

    it("refuses a FIFO at once instead of waiting for a writer", () => {
      const fifo = path.join(root, "media", "inbound", "own", "pipe");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);

      const result = run("read", root, "media/inbound/own/pipe");

      expect(result.signal).toBeNull();
      expect(result.code).not.toBe(0);
    });

    it("says why in one line, not a traceback", () => {
      fs.symlinkSync("../other/secret.txt", path.join(root, "media/inbound/own/link.txt"));

      const result = run("read", root, "media/inbound/own/link.txt");

      expect(result.code).not.toBe(0);
      expect(result.err).not.toContain("Traceback");
      expect(result.err.trim().split("\n")).toHaveLength(1);
      expect(result.err).toMatch(/^OSError: \[Errno 40\]/);
    });
  });
});

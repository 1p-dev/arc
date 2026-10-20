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
    const result = spawnSync("/bin/sh", ["-c", SANDBOX_PINNED_READ_SCRIPT, "pinned-read", ...args]);
    return { code: result.status, out: result.stdout.toString("utf8"), err: result.stderr.toString("utf8") };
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
    expect(run("list", root, "peek", "100").code).not.toBe(0);
  });
});

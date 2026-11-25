import { existsSync, linkSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { addApp, copyApp, removeAppFolder } from "./write.js";

/**
 * What a copy reads and what a remove deletes, against an app folder an agent filled: hard links to files outside,
 * files too big to read, bytes that are not text, links, and the workspace's protection list.
 */

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fixture = tempAppRoots();
});

afterEach(() => {
  fixture.done();
});

const copyArc = (name: string, newName?: string) =>
  copyApp(
    { from: { source: "arc", name }, projectId: PROJECT_A, ...(newName ? { name: newName } : {}) },
    fixture.roots,
  );

describe("a copy reads only the app's own plain files", () => {
  it("refuses a file hard-linked to a protected file outside the folder, and copies none of it", async () => {
    const configFile = path.join(fixture.base, "1p.json");
    writeFileSync(configFile, JSON.stringify({ gateway: { port: 1 } }));
    const dir = writeAppFolder(fixture.arc, "pulse");
    linkSync(configFile, path.join(dir, "notes.txt"));
    expect(await copyArc("pulse")).toMatchObject({ ok: false, code: "unsafe_folder" });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "pulse-copy"))).toBe(false);
  });

  it("refuses a file larger than an app may hold without reading it", async () => {
    const dir = writeAppFolder(fixture.arc, "pulse");
    // Sparse: costs no disk, and reading it whole would fail (past 2 GiB) or take the event loop.
    writeFileSync(path.join(dir, "big.bin"), "");
    truncateSync(path.join(dir, "big.bin"), 3 * 1024 * 1024 * 1024);
    expect(await copyArc("pulse")).toMatchObject({ ok: false, code: "invalid_files" });
    expect(existsSync(fixture.project(PROJECT_A)) ? readdirSync(fixture.project(PROJECT_A)) : []).toEqual([]);
  });

  it("copies a binary file byte for byte", async () => {
    const dir = writeAppFolder(fixture.arc, "pulse");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28]);
    writeFileSync(path.join(dir, "logo.png"), bytes);
    expect(await copyArc("pulse")).toMatchObject({ ok: true });
    expect(readFileSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "logo.png"))).toEqual(bytes);
  });

  it("refuses a symlink anywhere inside the tree, even to a file inside the app", async () => {
    const dir = writeAppFolder(fixture.arc, "pulse");
    symlinkSync(path.join(dir, "index.html"), path.join(dir, "again.html"));
    expect(await copyArc("pulse")).toMatchObject({ ok: false, code: "unsafe_folder" });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "pulse-copy"))).toBe(false);
  });

  it("refuses names that differ only by case or Unicode normalization inside the copied tree", async () => {
    const dir = writeAppFolder(fixture.arc, "pulse");
    writeFileSync(path.join(dir, "Note.txt"), "a");
    writeFileSync(path.join(dir, "note.txt"), "b");
    expect(await copyArc("pulse")).toMatchObject({ ok: false, code: "invalid_files" });
    const nfd = writeAppFolder(fixture.arc, "accents");
    writeFileSync(path.join(nfd, "café.txt"), "a");
    writeFileSync(path.join(nfd, "café.txt"), "b");
    expect(await copyArc("accents")).toMatchObject({ ok: false, code: "invalid_files" });
  });
});

describe("every write and remove takes only a plain app name", () => {
  it("refuses traversal, absolute, encoded, case and Unicode twins as the name to add, copy to or remove", async () => {
    writeAppFolder(fixture.arc, "pulse");
    const outside = path.join(fixture.base, "victim");
    writeAppFolder(fixture.base, "victim");
    for (const name of [
      "../victim",
      outside,
      "%2e%2e%2fvictim",
      "%252e%252e%252fvictim",
      "..\\victim",
      "Pulse",
      "pulsé",
    ]) {
      expect(
        await addApp({ projectId: PROJECT_A, name, files: goodFiles("board") }, fixture.roots),
        name,
      ).toMatchObject({
        ok: false,
        code: "invalid_name",
      });
      expect(await copyArc("pulse", name), name).toMatchObject({ ok: false, code: "invalid_name" });
      const removed = await removeAppFolder(
        { ref: { source: "project", projectId: PROJECT_A, name }, confirm: true },
        fixture.roots,
      );
      expect(removed.ok, name).toBe(false);
    }
    expect(existsSync(path.join(outside, "app.json"))).toBe(true);
  });
});

describe("a confirmed remove obeys the workspace's protection list", () => {
  it("refuses an app folder the list protects, and deletes nothing", async () => {
    expect(
      await addApp({ projectId: PROJECT_A, name: "locked", files: goodFiles("locked") }, fixture.roots),
    ).toMatchObject({
      ok: true,
    });
    fixture.protectedPaths.push("apps/locked");
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "locked" };
    expect(await removeAppFolder({ ref, confirm: true }, fixture.roots)).toMatchObject({
      ok: false,
      code: "protected_path",
    });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "locked", "app.json"))).toBe(true);
  });
});

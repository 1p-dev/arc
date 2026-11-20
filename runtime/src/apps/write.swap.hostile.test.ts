import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { addApp, copyApp, removeAppFolder } from "./write.js";

/**
 * A workspace is agent-writable, so its `apps/` folder, or one app's folder, can be swapped for a link between the
 * moment the apps code checks it and the moment it deletes, reads or writes there. These tests make the swap at
 * exactly that moment, from inside the filesystem call the code is about to make, and check that nothing outside
 * the workspace is deleted, read or written.
 */

const hook = vi.hoisted(() => ({ before: undefined as undefined | ((op: string, target: string) => void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  function wrap<A extends unknown[], R>(op: string, fn: (...args: A) => R): (...args: A) => R {
    return (...args: A) => {
      hook.before?.(op, String(args[0]));
      return fn(...args);
    };
  }
  const wrapped = {
    readdir: wrap("readdir", actual.readdir),
    opendir: wrap("opendir", actual.opendir),
    mkdir: wrap("mkdir", actual.mkdir),
  };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

let fixture: ReturnType<typeof tempAppRoots>;
let outside: string;

beforeEach(() => {
  fixture = tempAppRoots();
  outside = path.join(fixture.base, "outside");
  mkdirSync(outside);
});

afterEach(() => {
  hook.before = undefined;
  fixture.done();
});

/** Moves `folder` aside and puts a link to `target` in its place, once, on the first call that matches. */
function swapOnce(match: (op: string, target: string) => boolean, folder: string, target: string): () => boolean {
  let done = false;
  hook.before = (op, at) => {
    if (!done && match(op, at)) {
      done = true;
      renameSync(folder, `${folder}.orig`);
      symlinkSync(target, folder);
    }
  };
  return () => done;
}

const endsWith = (suffix: string) => (_op: string, at: string) => at.endsWith(`${path.sep}${suffix}`);

describe("an apps folder swapped for a link after it was checked", () => {
  it("a remove deletes nothing outside the workspace", async () => {
    expect(await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots)).toMatchObject({
      ok: true,
    });
    const victim = writeAppFolder(outside, "board");
    const swapped = swapOnce((op, at) => op === "readdir" && endsWith("apps")(op, at), fixture.project(PROJECT_A), outside);
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    await removeAppFolder({ ref, confirm: true }, fixture.roots).catch(() => undefined);
    expect(swapped()).toBe(true);
    expect(existsSync(path.join(victim, "app.json"))).toBe(true);
  });

  it("an add writes nothing outside the workspace", async () => {
    mkdirSync(fixture.project(PROJECT_A));
    const swapped = swapOnce(
      (op, at) => op === "mkdir" && path.basename(at).startsWith(".board."),
      fixture.project(PROJECT_A),
      outside,
    );
    await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots).catch(() => undefined);
    expect(swapped()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("an app folder swapped for a link after it was checked", () => {
  it("a copy reads nothing from where the link points", async () => {
    writeAppFolder(fixture.arc, "pulse");
    const victim = writeAppFolder(outside, "pulse");
    writeFileSync(path.join(victim, "secret.txt"), "TOP-SECRET");
    const swapped = swapOnce(endsWith("pulse"), path.join(fixture.arc, "pulse"), victim);
    const result = await copyApp({ from: { source: "arc", name: "pulse" }, projectId: PROJECT_A }, fixture.roots).catch(
      () => undefined,
    );
    expect(swapped()).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "secret.txt"))).toBe(false);
  });
});

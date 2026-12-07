import { existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { goodFiles, PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { listApps } from "./registry.js";
import { addApp, copyApp, removeAppFolder } from "./write.js";

/**
 * A workspace is agent-writable, so its `apps/` folder, or one app's folder, can be swapped for a link between the
 * moment the apps code checks it and the moment it deletes, reads or writes there. These tests make the swap at
 * exactly that moment, from inside the filesystem call the code is about to make, and check that nothing outside
 * the workspace is deleted, read, written, listed or counted. The code acts through folders it holds open
 * (`/proc/self/fd/<fd>/<name>`), so a hook matches on where such a path really leads (`realOf`).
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
    lstat: wrap("lstat", actual.lstat),
    open: wrap("open", actual.open),
    unlink: wrap("unlink", actual.unlink),
    writeFile: wrap("writeFile", actual.writeFile),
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

/** Where a `/proc/self/fd/<fd>/<name>` path really leads now; any other path as it is. */
function realOf(at: string): string {
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(at);
  if (!match) {
    return at;
  }
  try {
    return readlinkSync(`/proc/self/fd/${match[1]}`) + (match[2] ?? "");
  } catch {
    return at;
  }
}

/**
 * Moves `folder` aside and puts a link to `target` in its place, once, on the first call that matches. `match` gets
 * where the call's path really leads now, and the path as the code passed it (a held folder's is a descriptor path).
 */
function swapOnce(
  match: (op: string, target: string, raw: string) => boolean,
  folder: string,
  target: string,
): () => boolean {
  let done = false;
  hook.before = (op, at) => {
    if (!done && match(op, realOf(at), at)) {
      done = true;
      renameSync(folder, `${folder}.orig`);
      symlinkSync(target, folder);
    }
  };
  return () => done;
}

const endsWith = (suffix: string) => (_op: string, at: string) => at.endsWith(`${path.sep}${suffix}`);

const heldPath = /^\/proc\/self\/fd\/\d+\//;

describe("an apps folder swapped for a link after it was checked", () => {
  // The app's folder was checked; the swap comes as its remove is counted, through the apps folder held open. The
  // delete that follows pins the apps folder again, finds a link, and refuses.
  it("a remove refuses and deletes nothing outside the workspace when the swap comes as it counts", async () => {
    expect(
      await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots),
    ).toMatchObject({
      ok: true,
    });
    const victim = writeAppFolder(outside, "board");
    const swapped = swapOnce(
      (op, at, raw) => op === "lstat" && heldPath.test(raw) && endsWith(path.join("apps", "board"))(op, at),
      fixture.project(PROJECT_A),
      outside,
    );
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    const result = await removeAppFolder({ ref, confirm: true }, fixture.roots).catch(() => undefined);
    expect(swapped()).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "unsafe_folder" });
    expect(readdirSync(victim).toSorted()).toEqual(["app.json", "index.html"]);
  });

  // The swap comes in the middle of the delete, after its first file went: the walk goes on through the folders it
  // holds, so it finishes the app's own folder and never reaches the link's.
  it("a remove deletes nothing outside the workspace when the swap comes as it deletes", async () => {
    expect(
      await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots),
    ).toMatchObject({
      ok: true,
    });
    const victim = writeAppFolder(outside, "board");
    const swapped = swapOnce((op) => op === "unlink", fixture.project(PROJECT_A), outside);
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    await removeAppFolder({ ref, confirm: true }, fixture.roots).catch(() => undefined);
    expect(swapped()).toBe(true);
    expect(readdirSync(victim).toSorted()).toEqual(["app.json", "index.html"]);
  });

  it("an add writes nothing outside the workspace", async () => {
    mkdirSync(fixture.project(PROJECT_A));
    const swapped = swapOnce(
      (op, at) => op === "mkdir" && path.basename(at).startsWith(".board."),
      fixture.project(PROJECT_A),
      outside,
    );
    await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots).catch(
      () => undefined,
    );
    expect(swapped()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("an app folder swapped for a link after it was checked", () => {
  it("a copy reads nothing from where the link points", async () => {
    writeAppFolder(fixture.arc, "pulse");
    const victim = writeAppFolder(outside, "pulse");
    writeFileSync(path.join(victim, "secret.txt"), "TOP-SECRET");
    // At the tree's read, after the folder was checked.
    const swapped = swapOnce(
      (op, at) => (op === "opendir" || op === "readdir") && endsWith("pulse")(op, at),
      path.join(fixture.arc, "pulse"),
      victim,
    );
    const result = await copyApp({ from: { source: "arc", name: "pulse" }, projectId: PROJECT_A }, fixture.roots).catch(
      () => undefined,
    );
    expect(swapped()).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "secret.txt"))).toBe(false);
  });
});

describe("a folder inside the tree swapped for a link in the middle of a recursive walk", () => {
  it("a refused add's staging cleanup deletes nothing outside the workspace", async () => {
    // The attack: watch apps/ for the staging folder, plant a file so the exclusive write fails, then swap a folder
    // inside the staging folder for a link to the state dir as the cleanup lists it.
    mkdirSync(fixture.project(PROJECT_A));
    writeFileSync(path.join(outside, "app.js"), "outside, must survive");
    writeFileSync(path.join(outside, "keep.txt"), "outside, must survive");
    let planted = false;
    let swapped = false;
    hook.before = (op, at) => {
      const real = realOf(at);
      if (!planted && op === "writeFile" && real.endsWith(`${path.sep}js${path.sep}app.js`)) {
        planted = true;
        writeFileSync(real, "planted");
      } else if (planted && !swapped && op === "readdir" && path.basename(real) === "js") {
        swapped = true;
        renameSync(real, `${real}.orig`);
        symlinkSync(outside, real);
      }
    };
    const result = await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots);
    expect(planted && swapped).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "unsafe_folder" });
    expect(readdirSync(outside).toSorted()).toEqual(["app.js", "keep.txt"]);
  });

  it("a remove's dry run counts nothing from where a swapped subfolder points", async () => {
    expect(
      await addApp({ projectId: PROJECT_A, name: "board", files: goodFiles("board") }, fixture.roots),
    ).toMatchObject({
      ok: true,
    });
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(path.join(outside, `secret-${i}.bin`), Buffer.alloc(10_000));
    }
    const js = path.join(fixture.project(PROJECT_A), "board", "js");
    const swapped = swapOnce((op, at) => (op === "lstat" || op === "opendir") && at === js, js, outside);
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    const result = await removeAppFolder({ ref, confirm: false }, fixture.roots);
    expect(swapped()).toBe(true);
    if (result.ok) {
      expect(result.plan.files).toBeLessThanOrEqual(3);
      expect(result.plan.bytes).toBeLessThan(10_000);
    }
    expect(readdirSync(outside)).toHaveLength(5);
  });
});

describe("an apps folder swapped for a link as it is listed", () => {
  it("lists no name from where the link points", async () => {
    writeAppFolder(fixture.project(PROJECT_A), "board");
    mkdirSync(path.join(outside, "secret-project"));
    mkdirSync(path.join(outside, "Payroll-2026"));
    const apps = fixture.project(PROJECT_A);
    const swapped = swapOnce((op, at) => op === "readdir" && at === apps, apps, outside);
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(swapped()).toBe(true);
    const said = JSON.stringify(rows);
    expect(said).not.toContain("secret-project");
    expect(said).not.toContain("Payroll-2026");
  });
});

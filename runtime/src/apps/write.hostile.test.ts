import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appFilePathProblem, APP_MAX_FILES } from "./app-files.js";
import { goodFiles, PROJECT_A, PROJECT_NONE, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { getApp } from "./registry.js";
import { addApp, copyApp, removeAppFolder } from "./write.js";

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fixture = tempAppRoots();
});

afterEach(() => {
  fixture.done();
});

const add = (name: string, files: unknown, projectId = PROJECT_A) => addApp({ projectId, name, files }, fixture.roots);

describe("writing project apps", () => {
  it("adds an app that the registry then reads, leaving no staging folder behind", async () => {
    expect(await add("board", goodFiles("board"))).toMatchObject({ ok: true });
    expect(await getApp({ source: "project", projectId: PROJECT_A, name: "board" }, fixture.roots)).toMatchObject({
      ok: true,
    });
    expect(readdirSync(fixture.project(PROJECT_A))).toEqual(["board"]);
  });

  it("refuses every hostile file path, raw or percent-encoded once or twice", () => {
    for (const bad of [
      "../x.js",
      "/etc/passwd",
      "C:/x.js",
      "js\\app.js",
      "js/../../x.js",
      "./index.html",
      "js//app.js",
      "%2e%2e/x.js",
      "%252e%252e%252fx.js",
      "a\0b",
      ".env",
      "conf/.env.local",
      ".git/config",
      "%2eenv",
    ]) {
      expect(appFilePathProblem(bad), bad).not.toBeNull();
    }
    expect(appFilePathProblem("js/app.js")).toBeNull();
    expect(appFilePathProblem(".env.example")).toBeNull();
  });

  it("refuses too many files, too many bytes, a repeat by case, and a set without app.json or index.html", async () => {
    const many = Array.from({ length: APP_MAX_FILES + 1 }, (_, i) => ({ path: `f${i}.js`, content: "" }));
    expect(await add("many", many)).toMatchObject({ ok: false, code: "invalid_files" });
    const huge = [...goodFiles("huge"), { path: "big.js", content: "x".repeat(1024 * 1024) }];
    expect(await add("huge", huge)).toMatchObject({ ok: false, code: "invalid_files" });
    const twice = [...goodFiles("twice"), { path: "JS/APP.js", content: "" }];
    expect(await add("twice", twice)).toMatchObject({ ok: false, code: "invalid_files" });
    expect(await add("bare", goodFiles("bare").slice(0, 1))).toMatchObject({ ok: false, code: "invalid_files" });
    expect(await add("wrong", goodFiles("other"))).toMatchObject({ ok: false, code: "invalid_manifest" });
    expect(existsSync(fixture.project(PROJECT_A)) ? readdirSync(fixture.project(PROJECT_A)) : []).toEqual([]);
  });

  it("refuses a taken name, so a repeated add is a safe error, and a link planted at the target", async () => {
    expect(await add("board", goodFiles("board"))).toMatchObject({ ok: true });
    expect(await add("board", goodFiles("board"))).toMatchObject({ ok: false, code: "already_exists" });
    const elsewhere = path.join(fixture.base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(fixture.project(PROJECT_A), "planted"));
    expect(await add("planted", goodFiles("planted"))).toMatchObject({ ok: false, code: "already_exists" });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses an apps folder that is a link, and a project with no default workspace", async () => {
    const real = path.join(fixture.base, "real");
    mkdirSync(real);
    mkdirSync(path.dirname(fixture.project(PROJECT_A)), { recursive: true });
    symlinkSync(real, fixture.project(PROJECT_A));
    expect(await add("board", goodFiles("board"))).toMatchObject({ ok: false, code: "unsafe_root" });
    expect(readdirSync(real)).toEqual([]);
    expect(await add("board", goodFiles("board"), PROJECT_NONE)).toMatchObject({
      ok: false,
      code: "no_project_workspace",
    });
  });

  it("copies an Arc app into the project with its name rewritten, and never over an existing app", async () => {
    writeAppFolder(fixture.arc, "pulse");
    expect(
      await copyApp({ from: { source: "arc", name: "pulse" }, projectId: PROJECT_A }, fixture.roots),
    ).toMatchObject({
      ok: true,
      ref: { name: "pulse-copy" },
    });
    const copied = JSON.parse(readFileSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "app.json"), "utf8"));
    expect(copied.name).toBe("pulse-copy");
    const original = readFileSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "app.json"));
    expect(
      await copyApp(
        { from: { source: "arc", name: "pulse" }, projectId: PROJECT_A, name: "pulse-copy" },
        fixture.roots,
      ),
    ).toMatchObject({ ok: false, code: "already_exists" });
    expect(readFileSync(path.join(fixture.project(PROJECT_A), "pulse-copy", "app.json"))).toEqual(original);
  });

  it("removes only a project app, and only with confirm", async () => {
    writeAppFolder(fixture.arc, "pulse");
    expect(
      await removeAppFolder({ ref: { source: "arc", name: "pulse" }, confirm: true }, fixture.roots),
    ).toMatchObject({ ok: false, code: "not_writable" });
    expect(existsSync(path.join(fixture.arc, "pulse"))).toBe(true);
    await add("board", goodFiles("board"));
    const ref = { source: "project" as const, projectId: PROJECT_A, name: "board" };
    expect(await removeAppFolder({ ref, confirm: false }, fixture.roots)).toMatchObject({
      ok: true,
      removed: false,
      plan: { files: 3 },
    });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "board"))).toBe(true);
    expect(await removeAppFolder({ ref, confirm: true }, fixture.roots)).toMatchObject({ ok: true, removed: true });
    expect(existsSync(path.join(fixture.project(PROJECT_A), "board"))).toBe(false);
  });
});

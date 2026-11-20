import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT_A, PROJECT_NONE, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { getApp, listApps } from "./registry.js";

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fixture = tempAppRoots();
});

afterEach(() => {
  fixture.done();
});

describe("the Arc apps registry", () => {
  it("lists Arc's apps and a project's, each with its trust, the project's beside an Arc app of the same name", async () => {
    writeAppFolder(fixture.arc, "pulse");
    writeAppFolder(fixture.project(PROJECT_A), "pulse");
    writeAppFolder(fixture.project(PROJECT_A), "board");
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(rows.map((row) => [row.key, row.ok && row.trust])).toEqual([
      ["arc/pulse", "arc"],
      [`project/${PROJECT_A}/board`, "project"],
      [`project/${PROJECT_A}/pulse`, "project"],
    ]);
  });

  it("reports one bad app on its own row, beside two good ones", async () => {
    const root = fixture.project(PROJECT_A);
    writeAppFolder(root, "alpha");
    writeAppFolder(root, "gamma");
    const bad = writeAppFolder(root, "beta", { method: ["journal.query"] });
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(rows.filter((row) => row.ok).map((row) => row.ref.name)).toEqual(["alpha", "gamma"]);
    const beta = rows.find((row) => row.ref.name === "beta");
    expect(beta && !beta.ok && beta.problems.join(" ")).toContain("/method:");
    expect(bad).toBeTruthy();
  });

  it("refuses an app with no index.html, no app.json, or an app.json of 16 KB or more", async () => {
    const root = fixture.project(PROJECT_A);
    rmSync(path.join(writeAppFolder(root, "no-entry"), "index.html"));
    rmSync(path.join(writeAppFolder(root, "no-manifest"), "app.json"));
    const big = writeAppFolder(root, "big");
    writeFileSync(path.join(big, "app.json"), JSON.stringify({ pad: "x".repeat(17 * 1024) }));
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    const problem = (name: string) => {
      const row = rows.find((item) => item.ref.name === name);
      return row && !row.ok ? row.problems.join(" ") : "";
    };
    expect(problem("no-entry")).toContain("index.html is missing");
    expect(problem("no-manifest")).toContain("app.json is missing");
    expect(problem("big")).toContain("larger than");
  });

  it("gives a project with no default workspace, or no apps folder yet, no apps and no error", async () => {
    writeAppFolder(fixture.arc, "pulse");
    const rows = await listApps({ projectIds: [PROJECT_NONE, PROJECT_A] }, fixture.roots);
    // Control: the list is not empty, so the empty project sections are proven, not an empty answer.
    expect(rows.map((row) => row.key)).toEqual(["arc/pulse"]);
  });

  it("skips dot folders (a write in progress) and loose files, and reports a folder with a bad name", async () => {
    const root = fixture.project(PROJECT_A);
    writeAppFolder(root, "good");
    mkdirSync(path.join(root, ".good.tmp"), { recursive: true });
    writeFileSync(path.join(root, "README.md"), "hi");
    mkdirSync(path.join(root, "Bad_Name"));
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(rows.map((row) => [row.ref.name, row.ok])).toEqual([
      ["Bad_Name", false],
      ["good", true],
    ]);
  });

  it("gets one app by ref, and answers null for one that is not there", async () => {
    writeAppFolder(fixture.arc, "pulse");
    expect(await getApp({ source: "arc", name: "pulse" }, fixture.roots)).toMatchObject({ ok: true, trust: "arc" });
    expect(await getApp({ source: "arc", name: "nope" }, fixture.roots)).toBeNull();
    expect(await getApp({ source: "project", projectId: PROJECT_NONE, name: "pulse" }, fixture.roots)).toBeNull();
  });
});

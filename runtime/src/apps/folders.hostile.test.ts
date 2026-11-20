import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT_A, PROJECT_B, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { resolveAppDir } from "./folders.js";
import { getApp, listApps } from "./registry.js";

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fixture = tempAppRoots();
  writeAppFolder(fixture.arc, "pulse");
});

afterEach(() => {
  fixture.done();
});

describe("an app ref never becomes a path outside its root", () => {
  it("refuses traversal, absolute, encoded, backslash and Unicode names before touching the disk", async () => {
    const outside = path.join(fixture.base, "secret");
    writeAppFolder(path.dirname(outside), "secret");
    for (const name of [
      "../secret",
      "..",
      outside,
      "%2e%2e",
      "%252e%252e%252fsecret",
      "..\\secret",
      "pulse/../..",
      "Pulse",
      "pulsé",
      "pulse\0",
    ]) {
      const result = await resolveAppDir({ source: "arc", name }, fixture.roots);
      expect(result, name).toMatchObject({ ok: false, code: "invalid_name" });
    }
    // Control: the good name resolves, so the refusals above are the names'.
    expect(await resolveAppDir({ source: "arc", name: "pulse" }, fixture.roots)).toMatchObject({ ok: true });
  });

  it("refuses an app folder that is a link, even to a good app elsewhere", async () => {
    const elsewhere = writeAppFolder(path.join(fixture.base, "elsewhere"), "linked");
    symlinkSync(elsewhere, path.join(fixture.arc, "linked"));
    expect(await resolveAppDir({ source: "arc", name: "linked" }, fixture.roots)).toMatchObject({
      ok: false,
      code: "unsafe_folder",
    });
    const rows = await listApps({}, fixture.roots);
    expect(rows.find((row) => row.ref.name === "linked")).toMatchObject({ ok: false });
  });

  it("refuses an apps folder that is itself a link", async () => {
    const real = path.join(fixture.base, "real-apps");
    writeAppFolder(real, "inside");
    mkdirSync(path.dirname(fixture.project(PROJECT_A)), { recursive: true });
    symlinkSync(real, fixture.project(PROJECT_A));
    expect(
      await resolveAppDir({ source: "project", projectId: PROJECT_A, name: "inside" }, fixture.roots),
    ).toMatchObject({ ok: false, code: "unsafe_root" });
    const rows = await listApps({ projectIds: [PROJECT_A] }, fixture.roots);
    expect(rows.filter((row) => row.ok).map((row) => row.key)).toEqual(["arc/pulse"]);
  });

  it("refuses an app.json or index.html that is a symlink or a hard link to a file outside", async () => {
    const outsideFile = path.join(fixture.base, "outside.json");
    writeFileSync(outsideFile, JSON.stringify({ name: "hard" }));
    const hard = writeAppFolder(fixture.arc, "hard");
    const manifest = path.join(hard, "app.json");
    rmSync(manifest);
    linkSync(outsideFile, manifest);
    const soft = writeAppFolder(fixture.arc, "soft");
    rmSync(path.join(soft, "index.html"));
    symlinkSync(outsideFile, path.join(soft, "index.html"));
    expect(await getApp({ source: "arc", name: "hard" }, fixture.roots)).toMatchObject({ ok: false });
    expect(await getApp({ source: "arc", name: "soft" }, fixture.roots)).toMatchObject({ ok: false });
  });

  it("reads one project's app only under that project's ref", async () => {
    writeAppFolder(fixture.project(PROJECT_A), "mine");
    expect(await getApp({ source: "project", projectId: PROJECT_A, name: "mine" }, fixture.roots)).toMatchObject({
      ok: true,
    });
    expect(await getApp({ source: "project", projectId: PROJECT_B, name: "mine" }, fixture.roots)).toBeNull();
  });
});

import { rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { manifestFor, PROJECT_A, PROJECT_B, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { EMPTY_APP_PLACEMENTS, singleAppPage, updateAppPlacements } from "./placements.js";
import { createAppsService } from "./service.js";
import type { AppRef } from "./types.js";

const fsCounts = vi.hoisted(() => ({
  readdir: 0,
  readFile: 0,
  open: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readdir = (...args: Parameters<typeof actual.readdir>) => {
    fsCounts.readdir += 1;
    return actual.readdir(...args);
  };
  const readFile = (...args: Parameters<typeof actual.readFile>) => {
    fsCounts.readFile += 1;
    return actual.readFile(...args);
  };
  const open = (...args: Parameters<typeof actual.open>) => {
    fsCounts.open += 1;
    return actual.open(...args);
  };
  return {
    ...actual,
    readdir,
    readFile,
    open,
    default: { ...actual, readdir, readFile, open },
  };
});

let fixture: ReturnType<typeof tempAppRoots>;

beforeEach(() => {
  fsCounts.readdir = 0;
  fsCounts.readFile = 0;
  fsCounts.open = 0;
  fixture = tempAppRoots();
  setPlayerOneDbPathForTests(path.join(fixture.base, "1p.db"));
  updateAppPlacements(() => ({ ok: true, placements: EMPTY_APP_PLACEMENTS }));
});

afterEach(() => {
  vi.restoreAllMocks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fixture.done();
});

describe("apps.placements deduplicates roots, avoids readdir, and caches unchanged manifests", () => {
  it("resolves each project root once per placements() call and skips readdir + repeat manifest reads", async () => {
    const projectWorkspace = vi.fn(fixture.roots.projectWorkspace);
    const roots = { arcDir: fixture.roots.arcDir, projectWorkspace };
    const placed: AppRef[] = [];

    for (let i = 0; i < 6; i++) {
      const nameA = `app-a-${i}`;
      writeAppFolder(fixture.project(PROJECT_A), nameA, { places: ["page"], title: `A ${i}` });
      placed.push({ source: "project", projectId: PROJECT_A, name: nameA });

      const nameB = `app-b-${i}`;
      writeAppFolder(fixture.project(PROJECT_B), nameB, { places: ["page"], title: `B ${i}` });
      placed.push({ source: "project", projectId: PROJECT_B, name: nameB });
    }
    updateAppPlacements(() => ({
      ok: true,
      placements: {
        ...EMPTY_APP_PLACEMENTS,
        page: placed.map((ref) => singleAppPage(ref, { id: ref.name, title: ref.name })),
      },
    }));

    const service = createAppsService({ roots });
    fsCounts.readdir = 0;
    fsCounts.readFile = 0;
    fsCounts.open = 0;

    const first = await service.placements();
    expect(first.page).toHaveLength(12);
    expect(first.page.every((row) => !row.missing)).toBe(true);
    // 2 unique projects -> 2 projectWorkspace calls instead of 12, and 0 readdirs.
    expect(projectWorkspace).toHaveBeenCalledTimes(2);
    expect(fsCounts.readdir).toBe(0);

    projectWorkspace.mockClear();
    fsCounts.readdir = 0;
    fsCounts.readFile = 0;
    fsCounts.open = 0;

    const second = await service.placements();
    expect(second.page).toEqual(first.page);
    expect(projectWorkspace).toHaveBeenCalledTimes(2);
    expect(fsCounts.readdir).toBe(0);
    expect(fsCounts.open).toBe(0);
    expect(fsCounts.readFile).toBe(0);

    // Updating a manifest invalidates only that app's cached title.
    const targetManifest = path.join(fixture.project(PROJECT_A), "app-a-0", "app.json");
    writeFileSync(
      targetManifest,
      JSON.stringify(manifestFor("app-a-0", { title: "Renamed A 0", places: ["page"] })),
      "utf-8",
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(targetManifest, future, future);

    const third = await service.placements();
    expect(third.page.find((r) => r.key === `project/${PROJECT_A}/app-a-0`)?.title).toBe("Renamed A 0");

    // Replacing an app's index.html with a symlink is refused even after a cached hit.
    const outside = path.join(fixture.base, "outside.html");
    writeFileSync(outside, "<p>outside</p>", "utf-8");
    const targetEntry = path.join(fixture.project(PROJECT_B), "app-b-0", "index.html");
    rmSync(targetEntry);
    symlinkSync(outside, targetEntry);

    const fourth = await service.placements();
    const swapped = fourth.page.find((r) => r.key === `project/${PROJECT_B}/app-b-0`);
    expect(swapped?.problems?.length).toBeGreaterThan(0);
  });
});

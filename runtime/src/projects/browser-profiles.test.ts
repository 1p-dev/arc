import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  getProjectDefaultBrowserProfile,
  linkProjectBrowserProfile,
  listProjectBrowserProfiles,
  removeBrowserProfileBindings,
  setProjectDefaultBrowserProfile,
  unlinkProjectBrowserProfile,
} from "./browser-profiles.js";
import { createProject, deleteProject } from "./store.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-db-browser-profiles-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project browser profile bindings", () => {
  it("makes the first linked profile the project default and supports several profiles", () => {
    const project = createProject({ name: "Launch" });

    expect(linkProjectBrowserProfile({ projectId: project.id, profileName: "Client-One" })).toMatchObject({
      profileName: "client-one",
      isDefault: true,
    });
    expect(linkProjectBrowserProfile({ projectId: project.id, profileName: "client-two" })).toMatchObject({
      profileName: "client-two",
      isDefault: false,
    });
    expect(listProjectBrowserProfiles(project.id)).toEqual([
      expect.objectContaining({ profileName: "client-one", isDefault: true }),
      expect.objectContaining({ profileName: "client-two", isDefault: false }),
    ]);
    expect(getProjectDefaultBrowserProfile(project.id)).toBe("client-one");
  });

  it("moves and clears the default without deleting the shared browser profile", () => {
    const project = createProject({ name: "Campaign" });
    linkProjectBrowserProfile({ projectId: project.id, profileName: "alpha" });
    setProjectDefaultBrowserProfile(project.id, "beta");

    expect(getProjectDefaultBrowserProfile(project.id)).toBe("beta");
    expect(unlinkProjectBrowserProfile(project.id, "beta")).toBe(true);
    expect(getProjectDefaultBrowserProfile(project.id)).toBeNull();
    expect(listProjectBrowserProfiles(project.id)).toEqual([
      expect.objectContaining({ profileName: "alpha", isDefault: false }),
    ]);
  });

  it("supports one shared profile across projects and removes every binding on profile deletion", () => {
    const first = createProject({ name: "First" });
    const second = createProject({ name: "Second" });
    linkProjectBrowserProfile({ projectId: first.id, profileName: "shared" });
    linkProjectBrowserProfile({ projectId: second.id, profileName: "shared" });

    expect(removeBrowserProfileBindings("shared")).toBe(2);
    expect(listProjectBrowserProfiles(first.id)).toEqual([]);
    expect(listProjectBrowserProfiles(second.id)).toEqual([]);
  });

  it("reads a default profile linked before the rename under its old name as player-one (ruling 45)", () => {
    const project = createProject({ name: "Older" });
    // Linked through the writer, which stores the name it is given: the row an
    // older build left behind. Literal on purpose.
    linkProjectBrowserProfile({ projectId: project.id, profileName: "openclaw" });

    expect(getProjectDefaultBrowserProfile(project.id)).toBe("player-one");
    expect(listProjectBrowserProfiles(project.id)).toEqual([
      expect.objectContaining({ profileName: "player-one", isDefault: true }),
    ]);
    expect(unlinkProjectBrowserProfile(project.id, "player-one")).toBe(true);
    expect(listProjectBrowserProfiles(project.id)).toEqual([]);
  });

  it("cascades bindings when a project is deleted", () => {
    const project = createProject({ name: "Temporary" });
    linkProjectBrowserProfile({ projectId: project.id, profileName: "temporary" });
    deleteProject(project.id);

    expect(() => listProjectBrowserProfiles(project.id)).toThrow("project_not_found");
  });
});

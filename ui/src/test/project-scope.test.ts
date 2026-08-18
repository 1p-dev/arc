/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from "vitest";

import {
  ALL_PROJECTS_SCOPE_SENTINEL,
  PROJECT_SCOPE_STORAGE_KEY,
  SELECTED_PROJECT_STORAGE_KEY,
  projectScopeRouteSeed,
  projectScopeRouteSeedToken,
  readPersistedProjectScope,
  resolveProjectScope,
  searchWithoutAllProjectsRouteSeed,
  writePersistedProjectScope,
} from "@/lib/project-scope";

const DEFAULT_PROJECT_ID = "default-project";
const SECOND_PROJECT_ID = "project-two";

beforeEach(() => localStorage.clear());

describe("project scope persistence", () => {
  it("treats an empty store as the default concrete project", () => {
    expect(readPersistedProjectScope(DEFAULT_PROJECT_ID)).toEqual({
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      lastProjectId: DEFAULT_PROJECT_ID,
    });
  });

  it("keeps the all-projects sentinel separate from the last concrete project", () => {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_PROJECT_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    expect(readPersistedProjectScope(DEFAULT_PROJECT_ID)).toEqual({
      scope: { kind: "allProjects" },
      lastProjectId: SECOND_PROJECT_ID,
    });
  });

  it("writes an explicit sentinel without replacing the restore target", () => {
    writePersistedProjectScope({
      scope: { kind: "allProjects" },
      lastProjectId: SECOND_PROJECT_ID,
    });

    expect(localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)).toBe(
      SECOND_PROJECT_ID,
    );
    expect(localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY)).toBe(
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
  });
});

describe("project scope route seeds", () => {
  it("gives a decoded by-project id precedence over legacy scope=all", () => {
    expect(
      projectScopeRouteSeed(
        "/manage/active-agents/by-project/project%20two",
        "?scope=all",
      ),
    ).toEqual({ kind: "project", projectId: "project two" });
  });

  it("reads legacy scope=all outside Search", () => {
    expect(projectScopeRouteSeed("/jobs", "?scope=all&view=active")).toEqual({
      kind: "allProjects",
    });
  });

  it("keeps Search's scope filter separate and reads projects=all", () => {
    expect(projectScopeRouteSeed("/search", "?scope=all&q=refund")).toBeNull();
    expect(
      projectScopeRouteSeed(
        "/search",
        "?scope=sessions&projects=all&q=refund",
      ),
    ).toEqual({ kind: "allProjects" });
  });

  it("ignores a malformed encoded project id", () => {
    expect(
      projectScopeRouteSeed(
        "/manage/active-agents/by-project/%E0%A4%A",
        "?scope=all",
      ),
    ).toBeNull();
  });

  it("removes only the route-owned all-projects seed", () => {
    expect(
      searchWithoutAllProjectsRouteSeed(
        "/jobs/view/active",
        "?scope=all&view=failed",
      ),
    ).toBe("?view=failed");
    expect(
      searchWithoutAllProjectsRouteSeed(
        "/search",
        "?scope=sessions&projects=all&q=refund",
      ),
    ).toBe("?scope=sessions&q=refund");
    expect(
      searchWithoutAllProjectsRouteSeed("/jobs", "?scope=failed"),
    ).toBeNull();
  });

  it("tokens the route intent without unrelated query parameters", () => {
    const seed = { kind: "allProjects" } as const;
    expect(projectScopeRouteSeedToken("/jobs/view/active", seed)).toBe(
      projectScopeRouteSeedToken("/jobs/view/failed", seed),
    );
    expect(projectScopeRouteSeedToken("/cron", seed)).not.toBe(
      projectScopeRouteSeedToken("/jobs/view/active", seed),
    );
  });
});

describe("project scope resolution", () => {
  const projectIds = new Set([DEFAULT_PROJECT_ID, SECOND_PROJECT_ID]);

  it("keeps loading distinct from the intentional all-projects scope", () => {
    expect(
      resolveProjectScope({
        featuresReady: true,
        enabled: true,
        projectsReady: false,
        projectIds: new Set(),
        desiredScope: { kind: "allProjects" },
        lastProjectId: SECOND_PROJECT_ID,
        defaultProjectId: DEFAULT_PROJECT_ID,
      }),
    ).toEqual({
      scope: { kind: "unresolved" },
      lastProjectId: SECOND_PROJECT_ID,
    });
  });

  it("preserves all-projects after projects load", () => {
    expect(
      resolveProjectScope({
        featuresReady: true,
        enabled: true,
        projectsReady: true,
        projectIds,
        desiredScope: { kind: "allProjects" },
        lastProjectId: SECOND_PROJECT_ID,
        defaultProjectId: DEFAULT_PROJECT_ID,
      }),
    ).toEqual({
      scope: { kind: "allProjects" },
      lastProjectId: SECOND_PROJECT_ID,
    });
  });

  it("falls an unknown concrete id back to the default project", () => {
    expect(
      resolveProjectScope({
        featuresReady: true,
        enabled: true,
        projectsReady: true,
        projectIds,
        desiredScope: { kind: "project", projectId: "deleted-project" },
        lastProjectId: "deleted-project",
        defaultProjectId: DEFAULT_PROJECT_ID,
      }),
    ).toEqual({
      scope: { kind: "project", projectId: DEFAULT_PROJECT_ID },
      lastProjectId: DEFAULT_PROJECT_ID,
    });
  });
});

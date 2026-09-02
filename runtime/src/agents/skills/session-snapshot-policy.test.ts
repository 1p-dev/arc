import { describe, expect, it, vi } from "vitest";
import {
  isSkillsSnapshotStale,
  resolveAgentSkillsSnapshotForRun,
} from "./session-snapshot-policy.js";

describe("agent skills snapshot policy", () => {
  it("does not discover or persist workspace skills for Engram", () => {
    const resolveOrdinarySnapshot = vi.fn(() => ({
      skillsSnapshot: { prompt: "workspace skills" },
      needsPersistence: true,
    }));

    expect(
      resolveAgentSkillsSnapshotForRun({
        agentId: "engram",
        resolveOrdinarySnapshot,
      }),
    ).toEqual({ skillsSnapshot: undefined, needsPersistence: false });
    expect(resolveOrdinarySnapshot).not.toHaveBeenCalled();
  });

  it("leaves ordinary-agent snapshot resolution unchanged", () => {
    const resolution = {
      skillsSnapshot: { prompt: "workspace skills" },
      needsPersistence: true,
    };
    const resolveOrdinarySnapshot = vi.fn(() => resolution);

    expect(
      resolveAgentSkillsSnapshotForRun({
        agentId: "main",
        resolveOrdinarySnapshot,
      }),
    ).toBe(resolution);
    expect(resolveOrdinarySnapshot).toHaveBeenCalledOnce();
  });
});

describe("isSkillsSnapshotStale (#657)", () => {
  const fresh = { version: 7, projectId: "project-a" };

  it("keeps a snapshot whose version and project both still hold", () => {
    expect(
      isSkillsSnapshotStale({ snapshot: fresh, snapshotVersion: 7, projectId: "project-a" }),
    ).toBe(false);
  });

  it("drops a snapshot built under a different project at the same version", () => {
    // The workspace version cannot see this: project skills are deliberately
    // never added to the process-wide skill index, so a project change moves
    // nothing the version counts.
    expect(
      isSkillsSnapshotStale({ snapshot: fresh, snapshotVersion: 7, projectId: "project-b" }),
    ).toBe(true);
  });

  it("drops a snapshot that names a project when the run will use none", () => {
    expect(
      isSkillsSnapshotStale({ snapshot: fresh, snapshotVersion: 7, projectId: undefined }),
    ).toBe(true);
  });

  it("drops a snapshot that names no project when the run will use one", () => {
    // Also the shape every row written before this fix has.
    expect(
      isSkillsSnapshotStale({
        snapshot: { version: 7 },
        snapshotVersion: 7,
        projectId: "project-a",
      }),
    ).toBe(true);
  });

  it("keeps a project-less snapshot for a run that uses no project", () => {
    expect(
      isSkillsSnapshotStale({ snapshot: { version: 7 }, snapshotVersion: 7, projectId: undefined }),
    ).toBe(false);
  });

  it("still drops a snapshot older than the workspace skills version", () => {
    expect(
      isSkillsSnapshotStale({ snapshot: fresh, snapshotVersion: 8, projectId: "project-a" }),
    ).toBe(true);
  });

  it("ignores the version dimension entirely while no bump has happened", () => {
    // Version 0 means nothing has ever invalidated; an unversioned snapshot is
    // not stale on that account, which is the pre-existing contract.
    expect(
      isSkillsSnapshotStale({
        snapshot: { projectId: "project-a" },
        snapshotVersion: 0,
        projectId: "project-a",
      }),
    ).toBe(false);
  });

  it("treats an absent snapshot as stale for a run that uses a project", () => {
    expect(
      isSkillsSnapshotStale({ snapshot: undefined, snapshotVersion: 0, projectId: "project-a" }),
    ).toBe(true);
  });
});

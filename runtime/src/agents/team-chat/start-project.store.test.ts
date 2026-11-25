import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../../projects/entity-presence.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  hasSessionProjectAssignment,
  linkEntity,
  reconcileRequiredAgentProjectLinks,
  setSessionProjectId,
  setSystemAgentIds,
} from "../../projects/store.js";
import { readStartProject, DEFAULT_START_PROJECT_DEPS } from "./start-project.js";

/**
 * `readStartProject` against the real project store (A-1125-54, review of #347): the stub dependencies of the other
 * tests cannot say whether the agent `main`, which every project links, passes, or whether a link the operator made
 * is what decides.
 */

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "start-project-store-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  clearProjectEntityPresenceChecks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("a start's project against the real store", () => {
  it("lets the main agent name any project: it is linked to every one", () => {
    const testing = createProject({ name: "Harness Testing" });
    reconcileRequiredAgentProjectLinks();
    linkEntity("agent", "claude", testing.id);

    const answer = readStartProject(
      { raw: "harness testing", starterKey: "agent:main:main", targetAgentId: "claude" },
      DEFAULT_START_PROJECT_DEPS,
    );

    expect(answer).toEqual({ ok: true, projectId: testing.id });
  });

  it("lets another agent name a project only once the operator has linked it there", () => {
    const testing = createProject({ name: "Harness Testing" });
    reconcileRequiredAgentProjectLinks();
    linkEntity("agent", "claude", testing.id);
    const start = { raw: testing.id, starterKey: "agent:arc-manager:subagent:lead", targetAgentId: "claude" };

    expect(readStartProject(start, DEFAULT_START_PROJECT_DEPS)).toMatchObject({ ok: false, status: "forbidden" });

    linkEntity("agent", "arc-manager", testing.id);
    expect(readStartProject(start, DEFAULT_START_PROJECT_DEPS)).toEqual({ ok: true, projectId: testing.id });
  });

  it("refuses an agent the named project does not link, even from the main agent", () => {
    const testing = createProject({ name: "Harness Testing" });
    reconcileRequiredAgentProjectLinks();

    const answer = readStartProject(
      { raw: testing.id, starterKey: "agent:main:main", targetAgentId: "claude" },
      DEFAULT_START_PROJECT_DEPS,
    );

    expect(answer).toMatchObject({ ok: false, status: "forbidden" });
  });

  it("reads the starter's own project from its session row: naming it is naming none", () => {
    const one = createProject({ name: "Home" });
    reconcileRequiredAgentProjectLinks();
    setSessionProjectId("agent:main:main", one.id);

    expect(
      readStartProject(
        { raw: one.id, starterKey: "agent:main:main", targetAgentId: "claude" },
        DEFAULT_START_PROJECT_DEPS,
      ),
    ).toEqual({ ok: true });
  });

  it("knows whether a chat has a project on record, for an app's turn", () => {
    expect(DEFAULT_START_PROJECT_DEPS.sessionHasProject("agent:main:aa:new")).toBe(false);
    setSessionProjectId("agent:main:aa:new", DEFAULT_PROJECT_ID);
    expect(DEFAULT_START_PROJECT_DEPS.sessionHasProject("agent:main:aa:new")).toBe(true);
    expect(hasSessionProjectAssignment("agent:main:aa:new")).toBe(true);
  });
});

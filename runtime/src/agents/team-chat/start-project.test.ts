import { describe, expect, it } from "vitest";
import { readStartProject, type StartProjectDeps } from "./start-project.js";

/**
 * Which project a `teammate` start files its new chat under (A-1125-54). The
 * project is the starter's own unless it names another, and it may name only
 * one its own agent is linked to: the operator's own switch (a project's agent
 * links), so another project's workspace, memory and Vault approvals stay
 * behind a link the operator made. The new session's agent must work in it too.
 */

const HOME = "proj-home";
const TESTING = "proj-testing";
const OTHER = "proj-other";

const MEMBERS: Record<string, string[]> = {
  [HOME]: ["main", "arc-manager", "claude"],
  [TESTING]: ["main", "claude", "codex"],
  [OTHER]: ["arc-manager"],
};
const NAMES: Record<string, string> = { [HOME]: "Player One", [TESTING]: "Harness Testing", [OTHER]: "Other" };

function deps(overrides: Partial<StartProjectDeps> = {}): StartProjectDeps {
  return {
    resolveProject: (value) => {
      const hit = Object.entries(NAMES).filter(
        ([id, name]) => id === value || name.toLowerCase() === value.toLowerCase(),
      );
      if (hit.length === 0) {
        throw new Error("project_not_found");
      }
      if (hit.length > 1) {
        throw new Error("project_name_ambiguous");
      }
      return hit[0][0];
    },
    projectName: (id) => NAMES[id] ?? null,
    memberAgents: (id) => new Set(MEMBERS[id] ?? []),
    sessionProject: () => HOME,
    sessionHasProject: () => true,
    ...overrides,
  };
}

const START = { starterKey: "agent:main:main", targetAgentId: "claude" };

describe("a start that names no project", () => {
  it.each([undefined, null])("files the new chat where the starter is (%s)", (raw) => {
    expect(readStartProject({ ...START, raw }, deps())).toEqual({ ok: true });
  });
});

describe("a start that names a project its own agent is linked to", () => {
  it("takes it by id, as the starter's agent main is linked to every project", () => {
    expect(readStartProject({ ...START, raw: TESTING }, deps())).toEqual({ ok: true, projectId: TESTING });
  });

  it("takes it by exact name, in any case", () => {
    expect(readStartProject({ ...START, raw: "harness testing" }, deps())).toEqual({ ok: true, projectId: TESTING });
  });

  it("takes the project the starter is already in as naming none: nothing moves", () => {
    expect(readStartProject({ ...START, raw: HOME }, deps())).toEqual({ ok: true });
  });
});

describe("what is refused, plainly, before anything is started", () => {
  it("a project the starter's agent is not linked to", () => {
    const answer = readStartProject(
      { starterKey: "agent:arc-manager:subagent:lead", targetAgentId: "claude", raw: TESTING },
      deps(),
    );
    expect(answer).toMatchObject({ ok: false, status: "forbidden" });
    expect(answer.ok === false && answer.error).toMatch(/Harness Testing/);
    expect(answer.ok === false && answer.error).toMatch(/arc-manager/);
    expect(answer.ok === false && answer.error).toMatch(/not linked/);
  });

  it("a project whose roster does not hold the agent the start names", () => {
    const answer = readStartProject({ ...START, targetAgentId: "arc-manager", raw: TESTING }, deps());
    expect(answer).toMatchObject({ ok: false, status: "forbidden" });
    expect(answer.ok === false && answer.error).toMatch(/arc-manager/);
    expect(answer.ok === false && answer.error).toMatch(/Harness Testing/);
  });

  it("a project that does not exist", () => {
    const answer = readStartProject({ ...START, raw: "No Such Project" }, deps());
    expect(answer).toMatchObject({ ok: false, status: "error" });
    expect(answer.ok === false && answer.error).toMatch(/No Such Project/);
  });

  it("a project name two projects share: it asks for the id", () => {
    const answer = readStartProject(
      { ...START, raw: "twin" },
      deps({
        resolveProject: () => {
          throw new Error("project_name_ambiguous");
        },
      }),
    );
    expect(answer).toMatchObject({ ok: false, status: "error" });
    expect(answer.ok === false && answer.error).toMatch(/more than one project/i);
    expect(answer.ok === false && answer.error).toMatch(/id/);
  });

  it.each([42, true, {}, [], "", "   "])("a project that is not a name or an id (%j)", (raw) => {
    expect(readStartProject({ ...START, raw }, deps())).toMatchObject({ ok: false, status: "error" });
  });

  it("an unexpected failure of the project store is the refusal's, not a throw", () => {
    const answer = readStartProject(
      { ...START, raw: TESTING },
      deps({
        resolveProject: () => {
          throw new Error("database is locked");
        },
      }),
    );
    expect(answer).toMatchObject({ ok: false, status: "error" });
    expect(answer.ok === false && answer.error).not.toMatch(/database is locked/);
  });

  it("a starter key that names no agent links nothing", () => {
    expect(readStartProject({ ...START, starterKey: "", raw: TESTING }, deps())).toMatchObject({
      ok: false,
      status: "forbidden",
    });
  });
});

/**
 * A turn an Arc app drives (A-1125-54, the Arc lead's ruling): an app reaches its own project and nothing in another
 *, and the chat it drives is filed in that project, so a turn started by an app's message may file a
 * new chat only where its own chat is. A chat with no project on record cannot name one.
 */
describe("a turn an Arc app drives", () => {
  const FROM_APP = { ...START, viaApp: true };

  it("may not name another project, though its agent is linked to it", () => {
    const answer = readStartProject({ ...FROM_APP, raw: TESTING }, deps());
    expect(answer).toMatchObject({ ok: false, status: "forbidden" });
    expect(answer.ok === false && answer.error).toMatch(/app/i);
    expect(answer.ok === false && answer.error).toMatch(/its own project/);
  });

  it("may name its own project: the same as naming none", () => {
    expect(readStartProject({ ...FROM_APP, raw: HOME }, deps())).toEqual({ ok: true });
    expect(readStartProject({ ...FROM_APP, raw: null }, deps())).toEqual({ ok: true });
  });

  it("fails closed: a chat with no project on record may not name one, its own default included", () => {
    const unfiled = deps({ sessionHasProject: () => false });
    expect(readStartProject({ ...FROM_APP, raw: HOME }, unfiled)).toMatchObject({ ok: false, status: "forbidden" });
    expect(readStartProject({ ...FROM_APP, raw: TESTING }, unfiled)).toMatchObject({ ok: false, status: "forbidden" });
  });

  it("is refused before the starter's links are asked, so no roster is read for an app's turn", () => {
    let read = 0;
    readStartProject(
      { ...FROM_APP, raw: TESTING },
      deps({
        memberAgents: () => {
          read += 1;
          return new Set(["main", "claude"]);
        },
      }),
    );
    expect(read).toBe(0);
  });

  it("leaves the operator's own turn alone: the same start, from a turn no app drove, files in the named project", () => {
    expect(readStartProject({ ...START, viaApp: false, raw: TESTING }, deps())).toEqual({
      ok: true,
      projectId: TESTING,
    });
    expect(readStartProject({ ...START, raw: TESTING }, deps())).toEqual({ ok: true, projectId: TESTING });
  });

  it("still says a project that does not exist does not exist", () => {
    expect(readStartProject({ ...FROM_APP, raw: "No Such Project" }, deps())).toMatchObject({
      ok: false,
      status: "error",
    });
  });
});

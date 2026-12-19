import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appMethodRefusal, appProjectScope, type AppProjectLookup } from "./index.js";

/**
 * Review of #195 at f4d6f83b90: each case is an app opened in project A reaching project B through a method the
 * fence lets through unpinned. The secure answer is a refusal, or the read pinned to A. Every case here fails at the
 * reviewed head. The cases on instance-wide methods no longer apply: this installation's apps are the operator, so
 * they reach those as the operator's page does. They stay, turned round, so the change is visible.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const A_KEY = "agent:main:dashboard:aaaa";
const B_JOB = "job-b";

const FILED: Record<string, string> = { [A_KEY]: PROJECT_A };
const lookup: AppProjectLookup = {
  projectOfSession: (key) => FILED[key] ?? DEFAULT_PROJECT_ID,
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: (jobId, projectId) => jobId !== B_JOB && projectId === PROJECT_A,
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const inA = { internal: { app: mark } };
const live = { isLive: () => true };

/** Refused at the method gate or the fence, or let through only with the read pinned to A. */
function expectFencedToA(method: string, params: Record<string, unknown>, pin: string): void {
  if (appMethodRefusal(method, mark, live)) {
    return;
  }
  const answer = appProjectScope(method, params, inA, lookup);
  if (!answer.ok) {
    return;
  }
  expect(answer.params?.[pin], `${method} ${JSON.stringify(params)} reaches every project`).toBe(PROJECT_A);
}

/** Reached as the operator's page reaches it: past the gate and the fence, held to A as context, nothing pinned. */
function expectReaches(method: string, params: Record<string, unknown>): void {
  expect(appMethodRefusal(method, mark, live), method).toBeNull();
  expect(appProjectScope(method, params, inA, lookup), `${method} ${JSON.stringify(params)}`).toEqual({
    ok: true,
    project: PROJECT_A,
  });
}

/** Refused at the method gate or the fence. */
function expectRefused(method: string, params: Record<string, unknown>): void {
  const gate = appMethodRefusal(method, mark, live);
  const answer = appProjectScope(method, params, inA, lookup);
  expect(gate !== null || !answer.ok, `${method} ${JSON.stringify(params)} passes the fence`).toBe(true);
}

describe("#195 review: reads that cover every project when they name none", () => {
  it("session_index.search is pinned to the app's project", () => {
    expectFencedToA("session_index.search", { query: "salary" }, "projectId");
  });

  it("search.query, which is instance-wide, reaches this installation's app unpinned", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator.
    expectReaches("search.query", { q: "salary" });
  });

  it("job.operatorInbox, which is instance-wide, reaches this installation's app unpinned", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator.
    expectReaches("job.operatorInbox", {});
  });

  it("sessions.list, which takes no project, reaches this installation's app", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator.
    expectReaches("sessions.list", { includeLastMessage: true, includeDerivedTitles: true });
  });

  it("sidebar.chats.list cannot widen to every project with allProjects", () => {
    expectRefused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true });
  });

  it("site-wide mark counterpart: allows allProjects on sidebar.chats.list and unpinned session_index.search", () => {
    const siteMark: AppConnectionMark = {
      ...mark,
      siteWide: true,
      siteWidePageId: "dashboard",
      siteWideItemId: "live",
    };
    const siteInA = { internal: { app: siteMark } };
    const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (app) => app.siteWide === true };
    expect(
      appProjectScope("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true }, siteInA, activeLookup),
    ).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appProjectScope("session_index.search", { query: "salary" }, siteInA, activeLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
  });
});

describe("#195 review: writes that reach another project", () => {
  it("job.clear, which deletes every project's jobs, reaches this installation's app", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator.
    expectReaches("job.clear", {});
  });

  it("project.link, which is instance-wide, may move another project's job as the operator's page may", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator. `job` is a single-project entity,
    // so this moves B's job into A, as the operator may.
    expectReaches("project.link", { projectId: PROJECT_A, entityType: "job", entityId: B_JOB });
  });
});

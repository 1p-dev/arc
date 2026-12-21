import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import {
  APP_METHOD_REFUSED_CODE,
  APP_OUTSIDE_PROJECT_CODE,
  appCallProject,
  appHearsPayload,
  appParamsRefusal,
  appProjectScope,
  type AppProjectLookup,
} from "./index.js";

/**
 * Project scope holds (decision D-eb4868af24c2, 23 Nov 2026): an app opened in project A reaches A's sessions, jobs
 * and journal, and nothing of project B's, whatever it names and however it spells it. Each case is an app trying
 * to step out of its project.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const A_KEY = "agent:main:dashboard:aaaa";
const B_KEY = "agent:main:dashboard:bbbb";
const A_JOB = "job-a";

/** The stores as the gateway reads them: exact keys only, a key with no row in the Default Project. */
const FILED: Record<string, string> = { [A_KEY]: PROJECT_A, [B_KEY]: PROJECT_B };
const lookup: AppProjectLookup = {
  projectOfSession: (key) => FILED[key] ?? DEFAULT_PROJECT_ID,
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: (jobId, projectId) => jobId === A_JOB && projectId === PROJECT_A,
};

const mark = (scopeProjectId: string): AppConnectionMark => ({
  source: "arc",
  name: "arc-live",
  scopeProjectId,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
});
const inA = { internal: { app: mark(PROJECT_A) } };
const inDefault = { internal: { app: mark(DEFAULT_PROJECT_ID) } };

const scope = (method: string, params: Record<string, unknown>, client: typeof inA = inA) =>
  appProjectScope(method, params, client, lookup);

function expectOutside(method: string, params: Record<string, unknown>, client: typeof inA = inA): void {
  const answer = scope(method, params, client);
  expect(answer.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
  if (!answer.ok) {
    expect(answer.error.code).toBe("INVALID_REQUEST");
    expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    expect(answer.error.message).toContain("own project only");
  }
}

describe("an app's sessions stay in its project", () => {
  it("refuses another project's tree, and reads its own", () => {
    expectOutside("session_team.tree", { rootKey: B_KEY });
    expectOutside("session_team.tree", { sessionKey: B_KEY });
    expect(scope("session_team.tree", { rootKey: A_KEY })).toEqual({ ok: true, project: PROJECT_A });
  });

  it("refuses sending into another project's session, and passes its own", () => {
    expectOutside("sessions.send", { key: B_KEY, message: "hi" });
    expectOutside("sessions.steer", { key: B_KEY, message: "hi" });
    expectOutside("chat.send", { sessionKey: B_KEY, message: "hi" });
    expectOutside("chat.appendMessage", { sessionKey: B_KEY, message: "hi" });
    expect(scope("sessions.send", { key: A_KEY, message: "hi" })).toEqual({ ok: true, project: PROJECT_A });
    expect(scope("chat.send", { sessionKey: A_KEY, message: "hi" })).toEqual({ ok: true, project: PROJECT_A });
  });

  it("refuses another project's session under every name and list that carries one, on a project method", () => {
    expectOutside("chat.fork", { sourceSessionKey: B_KEY });
    expectOutside("sessions.create", { parentSessionKey: B_KEY, projectId: PROJECT_A });
    expectOutside("sessions.preview", { keys: [A_KEY, B_KEY] });
    expectOutside("session_index.archiveMany", { sessionKeys: [A_KEY, B_KEY] });
    // `key` is `sessionKey`'s alias in the session index.
    expectOutside("session_index.get", { key: B_KEY });
  });

  it("lets an instance-wide method name another project's session, as the operator's page may", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so an instance method holds nothing
    // to a project.
    expect(scope("sessions.list", { spawnedBy: B_KEY })).toEqual({ ok: true, project: PROJECT_A });
    expect(scope("trash.move", { type: "chat", items: [{ key: A_KEY }, { key: B_KEY }] })).toEqual({
      ok: true,
      project: PROJECT_A,
    });
  });

  it("refuses a crafted key that the store would read as another session", () => {
    // No row: the Default Project, which is not A.
    expectOutside("chat.send", { sessionKey: "agent:main:../x" });
    // A's key in capitals has no row as sent, so it is the Default Project's, not A's.
    expectOutside("chat.send", { sessionKey: A_KEY.toUpperCase() });
    // An app in the Default Project: B's key in capitals has no row as sent, but the store reads it as B's.
    expectOutside("sessions.send", { key: `  ${B_KEY.toUpperCase()} ` }, inDefault);
    // A brand-new key is the Default Project's, so the Default Project's app may name it.
    expect(scope("chat.send", { sessionKey: "agent:main:dashboard:new" }, inDefault)).toEqual({
      ok: true,
      project: DEFAULT_PROJECT_ID,
    });
  });
});

describe("an app names only its own project", () => {
  it("refuses journal.query for every project, another project's id, or a project's name", () => {
    expectOutside("journal.query", { project: "all" });
    expectOutside("journal.query", { project: "ALL" });
    expectOutside("journal.query", { project: PROJECT_B });
    expectOutside("journal.query", { project: "Project A" });
    expectOutside("journal.query", { project: null });
    expect(scope("journal.query", { project: PROJECT_A })).toEqual({ ok: true, project: PROJECT_A });
  });

  it("pins journal.query, session_index.list, job.list and sessions.create to its project when they name none", () => {
    expect(scope("journal.query", { limit: 10 })).toEqual({
      ok: true,
      project: PROJECT_A,
      params: { limit: 10, project: PROJECT_A },
    });
    expect(scope("session_index.list", {})).toEqual({
      ok: true,
      project: PROJECT_A,
      params: { projectId: PROJECT_A },
    });
    expect(scope("job.list", { summary: true })).toEqual({
      ok: true,
      project: PROJECT_A,
      params: { summary: true, projectId: PROJECT_A },
    });
    expect(scope("sessions.create", { message: "hi" })).toEqual({
      ok: true,
      project: PROJECT_A,
      params: { message: "hi", projectId: PROJECT_A },
    });
    expectOutside("session_index.list", { projectId: PROJECT_B });
    expectOutside("session_index.list", { projectId: "" });
    expectOutside("job.list", { projectId: PROJECT_B });
  });

  it("refuses a job outside its project", () => {
    expectOutside("job.get", { jobId: "job-b" });
    expect(scope("job.get", { jobId: A_JOB })).toEqual({ ok: true, project: PROJECT_A });
  });
});

describe("a fence that cannot read the store", () => {
  it("refuses the call rather than letting it through", () => {
    const failing: AppProjectLookup = {
      ...lookup,
      projectOfSession: () => {
        throw new Error("database is locked");
      },
    };
    const answer = appProjectScope("sessions.send", { key: A_KEY, message: "hi" }, inA, failing);
    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
  });
});

describe("an app's agent call", () => {
  it("names its session: an agent id alone reaches the agent's main session, wherever it is filed", () => {
    expectOutside("agent", { message: "hi", agentId: "main" });
    expectOutside("agent", { message: "hi", sessionKey: "" });
    expectOutside("agent", { message: "hi", sessionKey: B_KEY });
    expect(scope("agent", { message: "hi", sessionKey: A_KEY })).toEqual({ ok: true, project: PROJECT_A });
  });

  it("is refused a session id by the project fence, not the parameter table, and may name a delivery target", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. The parameter table
    // keeps only the stamps, so a session id passes it; the fence still refuses it, since it names a chat by no key.
    const withId = { message: "hi", sessionKey: A_KEY, sessionId: "s-1" };
    expect(appParamsRefusal("agent", withId, inA), JSON.stringify(withId)).toBeNull();
    expectOutside("agent", withId);
    // An app's message still carries the provenance the runtime stamps, never its own.
    const forged = { message: "hi", sessionKey: A_KEY, inputProvenance: {} };
    expect(appParamsRefusal("agent", forged, inA)?.error?.details).toEqual({ code: APP_METHOD_REFUSED_CODE });
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, and the operator's page may deliver.
    expect(appParamsRefusal("agent", { message: "hi", sessionKey: A_KEY, to: "+15550100" }, inA)).toBeNull();
  });
});

describe("an app's call that names a project", () => {
  // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. The project is context, so
  // a call that names one project the store holds is held to that one, as the UI switches project.
  const held: AppProjectLookup = { ...lookup, isProject: (id) => id === PROJECT_A || id === PROJECT_B };

  it("is held to the project it names, and reaches that project's chat and nothing of another's", () => {
    expect(appProjectScope("journal.query", { project: PROJECT_B }, inA, held)).toEqual({
      ok: true,
      project: PROJECT_B,
    });
    const intoB = { projectId: PROJECT_B, sessionKey: B_KEY, message: "hi" };
    expect(appProjectScope("chat.send", intoB, inA, held)).toEqual({ ok: true, project: PROJECT_B });
    // Held to B, A's chat is now the other project's.
    const crossed = appProjectScope("chat.send", { projectId: PROJECT_B, sessionKey: A_KEY, message: "hi" }, inA, held);
    expect(crossed.ok).toBe(false);
    // Naming none keeps the app's own project, so B's chat stays refused.
    expect(appProjectScope("chat.send", { sessionKey: B_KEY, message: "hi" }, inA, held).ok).toBe(false);
  });

  it("is refused a project the store does not hold, and two different projects at once", () => {
    for (const lookupOf of [held, lookup]) {
      const unheld = { project: "cccccccc-0000-4000-8000-00000000000c" };
      const answer = appProjectScope("journal.query", unheld, inA, lookupOf);
      expect(answer.ok).toBe(false);
      if (!answer.ok) {
        expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
        expect(answer.error.message).toContain("the store does not hold");
      }
    }
    const two = appProjectScope("session_index.list", { projectId: PROJECT_B, project: PROJECT_A }, inA, held);
    expect(two.ok).toBe(false);
  });
});

describe("the person's own connection", () => {
  it("is not fenced or pinned", () => {
    for (const client of [{}, null, undefined, { internal: {} }]) {
      expect(appProjectScope("journal.query", { project: "all" }, client, lookup)).toEqual({ ok: true });
      expect(appProjectScope("session_index.list", {}, client, lookup)).toEqual({ ok: true });
      expect(appProjectScope("agent", { agentId: "main", message: "hi" }, client, lookup)).toEqual({ ok: true });
    }
  });
});

describe("events an app hears", () => {
  it("never one about another project's session", () => {
    const app = mark(PROJECT_A);
    expect(appHearsPayload(app, { sessionKey: B_KEY, phase: "message" }, lookup)).toBe(false);
    expect(appHearsPayload(app, { what: "journal", sessionKey: B_KEY, rootKey: B_KEY }, lookup)).toBe(false);
    expect(appHearsPayload(app, { sessionKey: A_KEY, phase: "message" }, lookup)).toBe(true);
    // An event about no session is heard as before.
    expect(appHearsPayload(app, { what: "journal" }, lookup)).toBe(true);
    expect(appHearsPayload(app, undefined, lookup)).toBe(true);
  });

  it("not one whose lookup fails", () => {
    const failing: AppProjectLookup = {
      ...lookup,
      projectOfSession: () => {
        throw new Error("database is locked");
      },
    };
    expect(appHearsPayload(mark(PROJECT_A), { sessionKey: A_KEY }, failing)).toBe(false);
  });
});

describe("site-wide mark: project apps and cross-project reach", () => {
  const held: AppProjectLookup = {
    ...lookup,
    isProject: (id) => id === PROJECT_A || id === PROJECT_B,
    isSiteWideActive: (app) => app.siteWide === true,
  };
  const projectAppHeld: AppConnectionMark = {
    source: "project",
    projectId: PROJECT_A,
    name: "tracker",
    scopeProjectId: PROJECT_A,
    credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
  };
  const projectAppSiteWide: AppConnectionMark = {
    ...projectAppHeld,
    siteWide: true,
    siteWidePageId: "ops",
    siteWideItemId: "tracker",
  };

  it("appCallProject follows the named project or host project only when live-verified siteWide is passed, failing closed otherwise", () => {
    expect(appCallProject(projectAppHeld, { project: PROJECT_B })).toBe(PROJECT_A);
    // Without live-verified `siteWide: true`, `appCallProject` fails closed to `scopeProjectId`.
    expect(appCallProject(projectAppSiteWide, { project: PROJECT_B })).toBe(PROJECT_A);
    expect(appCallProject(projectAppSiteWide, { project: PROJECT_B }, { siteWide: true })).toBe(PROJECT_B);
    expect(
      appCallProject(
        projectAppSiteWide,
        { project: PROJECT_A },
        { siteWide: true, params: { projectId: PROJECT_B }, isProject: held.isProject },
      ),
    ).toBe(PROJECT_B);
    expect(
      appCallProject(
        projectAppSiteWide,
        { project: PROJECT_A },
        { siteWide: true, params: { projectId: "unknown" }, isProject: held.isProject },
      ),
    ).toBe(PROJECT_A);
  });

  it("lets a site-wide project app reach every project's sessions, jobs, unpinned reads, and chat events", () => {
    const siteClient = { internal: { app: projectAppSiteWide } };
    expect(
      appProjectScope("chat.send", { sessionKey: B_KEY, message: "hi" }, siteClient, held, { project: PROJECT_B }),
    ).toEqual({
      ok: true,
      project: PROJECT_B,
      siteWide: true,
    });
    expect(appProjectScope("job.get", { jobId: "job-b" }, siteClient, held)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appProjectScope("journal.query", { project: "all" }, siteClient, held)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appProjectScope("session_index.list", {}, siteClient, held)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appHearsPayload(projectAppSiteWide, { sessionKey: B_KEY, phase: "message" }, held, "chat")).toBe(true);
    expect(appHearsPayload(projectAppHeld, { sessionKey: B_KEY, phase: "message" }, held, "chat")).toBe(false);
  });

  it("still refuses a project-held project app sending allProjects: true and a siteWide marker in params", () => {
    const heldClient = { internal: { app: projectAppHeld } };
    const answer = appProjectScope(
      "sidebar.chats.list",
      { projectId: PROJECT_A, allProjects: true, siteWide: true, scope: "site" },
      heldClient,
      held,
    );
    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
  });

  it("still enforces sessionId refusal, required chat/job params, and unknown project refusal for a site-wide mark", () => {
    const siteClient = { internal: { app: projectAppSiteWide } };
    expect(appProjectScope("agent", { message: "hi", agentId: "main" }, siteClient, held).ok).toBe(false);
    expect(appProjectScope("agent", { message: "hi", sessionKey: B_KEY, sessionId: "s-1" }, siteClient, held).ok).toBe(
      false,
    );
    expect(appProjectScope("job.get", {}, siteClient, held).ok).toBe(false);
    expect(
      appProjectScope("journal.query", { project: "cccccccc-0000-4000-8000-00000000000c" }, siteClient, held).ok,
    ).toBe(false);
  });
});

describe("a project's own app (A-1126-04)", () => {
  // It opens with no approval step, as Arc's own do, and its credential is minted in its own project only
  // (`app-session-rpc.ts`). Its calls default to that project, whatever project the host or the connection last held.
  const own: AppConnectionMark = {
    source: "project",
    projectId: PROJECT_A,
    name: "standup",
    scopeProjectId: PROJECT_A,
    currentProjectId: PROJECT_B,
    credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
  };
  const projectApp = { internal: { app: own } };
  const held: AppProjectLookup = { ...lookup, isProject: (id) => id === PROJECT_A || id === PROJECT_B };

  it("is held to its own project, not the one the connection last held", () => {
    expect(appProjectScope("session_team.tree", { rootKey: A_KEY }, projectApp, held)).toEqual({
      ok: true,
      project: PROJECT_A,
    });
    expect(appProjectScope("session_team.tree", { rootKey: B_KEY }, projectApp, held).ok).toBe(false);
    expect(appProjectScope("journal.query", {}, projectApp, held)).toMatchObject({ ok: true, project: PROJECT_A });
  });

  it("is refused a project the host stamps on its call that is not its own", () => {
    const answer = appProjectScope("journal.query", {}, projectApp, held, { project: PROJECT_B });
    expect(answer.ok).toBe(false);
    if (!answer.ok) {
      expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
    expect(appProjectScope("journal.query", {}, projectApp, held, { project: PROJECT_A })).toMatchObject({
      ok: true,
      project: PROJECT_A,
    });
  });

  it("may name another project the store holds, as Arc's own apps may (D-1125-app-reach), and no project it does not", () => {
    expect(appProjectScope("journal.query", { project: PROJECT_B }, projectApp, held)).toEqual({
      ok: true,
      project: PROJECT_B,
    });
    const unheld = appProjectScope(
      "journal.query",
      { project: "cccccccc-0000-4000-8000-00000000000c" },
      projectApp,
      held,
    );
    expect(unheld.ok).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import {
  APP_OUTSIDE_PROJECT_CODE,
  APP_PROJECT_PINS,
  APP_SESSION_ENDED_CODE,
  appMethodRefusal,
  appProjectScope,
  type AppProjectLookup,
} from "./index.js";
import { readTouches } from "./project-touch.js";

/**
 * Frank's design (24 Nov 2026): the method registry decides what a call may do, and the value reader only refuses. A
 * call to a project-scoped method whose request also names another project's chat, project or entity, under any name
 * and at any depth, is refused. A call to an instance-wide method, or one that declares no scope, holds nothing to a
 * project: this installation's apps are the operator and reach it as the operator's page does (Frank, 24 Nov 2026,
 * 23:00-23:03). A method on no list at all is still refused at the method gate.
 */

const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const A_KEY = "agent:main:dashboard:aaaa";
const B_KEY = "agent:main:dashboard:bbbb";

const FILED: Record<string, string> = {
  [A_KEY]: PROJECT_A,
  [B_KEY]: PROJECT_B,
  // Chats a bare alias reaches: `asession` is `agent:main:asession`.
  "agent:main:asession": PROJECT_A,
  "agent:main:bsession": PROJECT_B,
};
/** Entities as the link table holds them: a job each, a flow of B's, a team both hold, an agent of the Default Project. */
const LINKED: Record<string, string[]> = {
  "job-a": [PROJECT_A],
  "job-b": [PROJECT_B],
  "flow-b-1": [PROJECT_B],
  "team-shared": [PROJECT_A, PROJECT_B],
  main: [DEFAULT_PROJECT_ID],
};
const lookup: AppProjectLookup = {
  projectOfSession: (key) => FILED[key] ?? DEFAULT_PROJECT_ID,
  canonicalSessionKey: (key) =>
    key.includes(":") ? key.trim().toLowerCase() : `agent:main:${key.trim().toLowerCase()}`,
  filedProjectOfSession: (key) => FILED[key] ?? null,
  jobInProject: (jobId, projectId) => LINKED[jobId]?.includes(projectId) ?? false,
  entityProjects: (id) => LINKED[id] ?? [],
  isProject: (value) => value === PROJECT_A || value === PROJECT_B || value === DEFAULT_PROJECT_ID,
};
const mark: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  scopeProjectId: PROJECT_A,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
};
const inA = { internal: { app: mark } };
const live = { isLive: () => true };

const scope = (method: string, params: unknown) => appProjectScope(method, params, inA, lookup);
const refused = (method: string, params: unknown) => {
  const answer = scope(method, params);
  expect(answer.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
  if (!answer.ok) {
    expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
  }
};
const allowed = (method: string, params: unknown) => {
  expect(scope(method, params).ok, `${method} ${JSON.stringify(params)}`).toBe(true);
};
/** A send into the app's own chat, which is project-scoped, with whatever else the request carries. */
const send = (extra: Record<string, unknown>) => ({ sessionKey: A_KEY, message: "hi", ...extra });

describe("a method that is instance-wide or declares no scope", () => {
  it("reaches this installation's app whatever it names, held to the project it names or its own, and pins nothing", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator. The project is context: a call that
    // names one the store holds is held to it, and one that names none stays on the app's own.
    for (const method of [
      "cron.list",
      "cron.add",
      "agents.list",
      "agents.update",
      "teams.update",
      "health",
      "apps.list",
    ]) {
      expect(appMethodRefusal(method, mark, live), method).toBeNull();
      for (const [params, project] of [
        [{}, PROJECT_A],
        [{ limit: 5, message: "hello there" }, PROJECT_A],
        [{ target: A_KEY }, PROJECT_A],
        [{ sessionKey: A_KEY, jobId: "job-a", projectId: PROJECT_A }, PROJECT_A],
        [{ target: B_KEY, jobId: "job-b", projectId: PROJECT_B }, PROJECT_B],
      ] as const) {
        expect(scope(method, params), `${method} ${JSON.stringify(params)}`).toEqual({ ok: true, project });
      }
    }
    allowed("cron.list", [1, 2]);
    allowed("cron.list", null);
  });

  it("reaches this installation's app at the method gate even when it is on no list at all", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI, so the method gate
    // refuses them nothing; a downloaded app is still refused it (`method-fence.downloaded.test.ts`).
    expect(appMethodRefusal("someplugin.anything", mark, live)).toBeNull();
    // An ended credential is still refused, whatever the method.
    expect(appMethodRefusal("someplugin.anything", mark, { isLive: () => false })?.details).toEqual({
      code: APP_SESSION_ENDED_CODE,
    });
  });
});

describe("a project-scoped method whose request also names something of another project", () => {
  it("is refused another project's chat, at any depth and under any name", () => {
    allowed("chat.send", send({}));
    refused("chat.send", send({ target: B_KEY }));
    refused("chat.send", send({ nested: { deep: [{ somewhere: B_KEY }] } }));
    refused("chat.send", send({ first: A_KEY, second: B_KEY }));
    // A key in another spelling is read as the store reads it.
    refused("chat.send", send({ target: `  ${B_KEY.toUpperCase()}  ` }));
    refused("chat.send", send({ target: A_KEY.toUpperCase() }));
    refused("chat.send", send({ target: "agent:main:../x" }));
  });

  it("is refused another project's chat used as the name of a field, and takes its own", () => {
    refused("chat.send", send({ byChat: { [B_KEY]: { every: "1h" } } }));
    refused("chat.send", send({ patches: [{ [B_KEY.toUpperCase()]: 1 }] }));
    allowed("chat.send", send({ byChat: { [A_KEY]: { every: "1h" } } }));
  });

  it("is refused another project's chat named by a bare alias, and takes its own", () => {
    refused("chat.send", send({ target: "bsession" }));
    refused("chat.send", send({ chat: { alias: "bsession" } }));
    allowed("chat.send", send({ target: "asession" }));
    // An alias no chat answers to is nobody's, and a plain word is not a chat.
    allowed("chat.send", send({ mode: "nosuchalias" }));
  });

  it("is refused another project's entity by its id under any name, and takes its own and a shared one", () => {
    refused("chat.send", send({ who: "job-b" }));
    refused("chat.send", send({ steps: [{ run: "flow-b-1" }] }));
    // An agent the Default Project holds, named by an app in another project.
    refused("chat.send", send({ agent: "main" }));
    allowed("chat.send", send({ who: "job-a" }));
    allowed("chat.send", send({ team: "team-shared" }));
    allowed("chat.send", send({ note: "abc-123-xyz" }));
  });

  it("is refused another project's id under any name, `all`, and takes its own", () => {
    refused("chat.send", send({ scope: PROJECT_B }));
    refused("chat.send", send({ filter: { in: [PROJECT_A, PROJECT_B] } }));
    allowed("chat.send", send({ scope: PROJECT_A }));
    refused("chat.send", send({ projectId: "all" }));
  });

  it("is refused a request for every project, wherever the flag sits and however it is spelled", () => {
    refused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true });
    refused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: "true" });
    refused("sidebar.chats.list", { projectId: PROJECT_A, filter: { includeAllChats: 1 } });
    refused("sidebar.chats.list", { projectId: PROJECT_A, ALLPROJECTS: true });
    allowed("sidebar.chats.list", { projectId: PROJECT_A, allProjects: false });
    allowed("sidebar.chats.list", {});
  });
});

describe("a request too large to read whole", () => {
  it("is refused rather than read in part", () => {
    refused("chat.send", send({ keys: Array.from({ length: 300 }, (_, i) => `agent:main:dashboard:k${i}`) }));
    refused("chat.send", send({ ids: Array.from({ length: 60 }, (_, i) => `entity-${i}`) }));
    let deep: unknown = A_KEY;
    for (let i = 0; i < 20; i += 1) {
      deep = { next: deep };
    }
    refused("chat.send", send({ deep }));
    refused("chat.send", send({ rows: Array.from({ length: 600 }, () => 1) }));
  });

  it("reads a long text as text, not as an id", () => {
    allowed("chat.send", send({ note: "x".repeat(400) }));
    expect(readTouches({ note: "a plain sentence with spaces" })).toMatchObject({ sessionKeys: [], ids: [] });
  });
});

describe("a fence that cannot read the link table", () => {
  it("refuses the call rather than letting it through", () => {
    const failing: AppProjectLookup = {
      ...lookup,
      entityProjects: () => {
        throw new Error("database is locked");
      },
    };
    const answer = appProjectScope("chat.send", send({ who: "job-a" }), inA, failing);
    expect(answer.ok).toBe(false);
  });
});

describe("the reads that cover every project", () => {
  it("are pinned to the call's project, from the registry's declarations, and held to another project they name", () => {
    expect(Object.keys(APP_PROJECT_PINS).toSorted()).toEqual(
      [
        "job.list",
        "journal.board",
        "journal.query",
        "operator.inboxList",
        "operator.inboxThread",
        "project.get",
        "project.links.list",
        "project.members.list",
        "session_index.list",
        "session_index.search",
        "sessions.create",
        "sidebar.chats.list",
        "sidebar.chats.unread_summary",
        "workspace.files.signUrl",
      ].toSorted(),
    );
    expect(scope("session_index.search", { query: "salary" })).toEqual({
      ok: true,
      project: PROJECT_A,
      params: { query: "salary", projectId: PROJECT_A },
    });
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. A project the store
    // holds, named in the call, is the one the read is held to; one it does not hold is refused.
    expect(scope("session_index.search", { query: "salary", projectId: PROJECT_B })).toEqual({
      ok: true,
      project: PROJECT_B,
    });
    refused("session_index.search", { query: "salary", projectId: "cccccccc-0000-4000-8000-00000000000c" });
  });
});

describe("site-wide mark vs project-held mark", () => {
  const siteMark: AppConnectionMark = {
    ...mark,
    siteWide: true,
    siteWidePageId: "dashboard",
    siteWideItemId: "live",
  };
  const siteClient = { internal: { app: siteMark } };
  const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (app) => app.siteWide === true };

  it("still refuses a project-held app that sends allProjects and a siteWide marker in its params", () => {
    refused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true, siteWide: true, scope: "site" });
    refused("chat.send", send({ target: B_KEY, allProjects: true, siteWide: true }));
  });

  it("fails closed when lookup omits isSiteWideActive even on a static siteWide: true mark", () => {
    expect(
      appProjectScope("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true }, siteClient, lookup).ok,
    ).toBe(false);
  });

  it("allows widening flags and cross-project sessions, entities, and unpinned reads for a site-wide mark", () => {
    expect(
      appProjectScope("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true }, siteClient, activeLookup),
    ).toEqual({ ok: true, project: PROJECT_A, siteWide: true });
    expect(
      appProjectScope(
        "sidebar.chats.list",
        { projectId: PROJECT_A, filter: { includeAllChats: 1 } },
        siteClient,
        activeLookup,
      ),
    ).toEqual({ ok: true, project: PROJECT_A, siteWide: true });
    expect(
      appProjectScope("chat.send", send({ target: B_KEY, who: "job-b", scope: PROJECT_B }), siteClient, activeLookup),
    ).toEqual({ ok: true, project: PROJECT_A, siteWide: true });
    expect(appProjectScope("chat.send", send({ target: "bsession" }), siteClient, activeLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    // Unpinned reads stay unpinned for site-wide marks.
    expect(appProjectScope("session_index.search", { query: "salary" }, siteClient, activeLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appProjectScope("journal.query", { project: "all" }, siteClient, activeLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
  });

  it("keeps the size limit, sessionId refusal, and method-scope declarations for a site-wide mark", () => {
    const tooWide = appProjectScope(
      "chat.send",
      send({ rows: Array.from({ length: 600 }, () => 1) }),
      siteClient,
      activeLookup,
    );
    expect(tooWide.ok).toBe(false);
    const withSessionId = appProjectScope("chat.send", send({ sessionId: "sid-1" }), siteClient, activeLookup);
    expect(withSessionId.ok).toBe(false);
    const missingChat = appProjectScope("chat.send", { message: "hi" }, siteClient, activeLookup);
    expect(missingChat.ok).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import type { AppConnectionMark } from "../app-credential.js";
import { APP_OUTSIDE_PROJECT_CODE, APP_PROJECT_PINS, appProjectScope, type AppProjectLookup } from "./index.js";
import { readTouches } from "./project-touch.js";

/**
 * Option B: no method list, so a method nobody has looked at (`cron.add`, `agents.update`, a plugin's) is judged by
 * what its request names (PR 195 review, P1). Each case is an app in project A calling a method that is on no list,
 * and naming things under names no table knows: it reaches A's, and nothing of B's.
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
  canonicalSessionKey: (key) => (key.includes(":") ? key.trim().toLowerCase() : `agent:main:${key.trim().toLowerCase()}`),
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

describe("a method on no list that names nothing the fence can place", () => {
  it("is refused: what it touches cannot be resolved to the app's project", () => {
    for (const method of ["cron.list", "agents.list", "teams.list", "health", "apps.list", "sessions.delete"]) {
      refused(method, {});
      refused(method, { limit: 5, message: "hello there" });
    }
    // Not an object at all.
    refused("cron.list", [1, 2]);
    refused("cron.list", null);
    refused("cron.list", "agent");
  });

  it("is refused when it names an id no project links, since nothing places it in the app's project", () => {
    refused("cron.remove", { id: "0b1c2d3e-0000-4000-8000-000000000001" });
    refused("agents.update", { target: "flow-unknown" });
  });
});

describe("a method on no list that names a chat under a name no table knows", () => {
  it("reaches its own chat and not another project's, at any depth", () => {
    allowed("cron.add", { target: A_KEY, every: "1h" });
    refused("cron.add", { target: B_KEY });
    refused("cron.add", { schedule: { deliver: { chat: B_KEY } } });
    refused("cron.add", { rules: [{ when: "x" }, { after: [{ to: B_KEY }] }] });
    // Its own beside another's: the other decides.
    refused("cron.add", { first: A_KEY, second: B_KEY });
    // A key in another spelling is read as the store reads it.
    refused("cron.add", { target: `  ${B_KEY.toUpperCase()}  ` });
    refused("cron.add", { target: A_KEY.toUpperCase() });
  });

  it("is refused a crafted key or a new key, which the store files in the Default Project", () => {
    refused("cron.add", { target: "agent:main:../x" });
    refused("cron.add", { target: "agent:main:dashboard:new" });
  });
});

describe("a method on no list that names a chat in a way a name-keyed table misses", () => {
  it("is refused another project's chat used as the name of a field, at any depth", () => {
    refused("cron.add", { byChat: { [B_KEY]: { every: "1h" } } });
    refused("cron.add", { target: A_KEY, patches: [{ [B_KEY.toUpperCase()]: 1 }] });
    allowed("cron.add", { byChat: { [A_KEY]: { every: "1h" } } });
  });

  it("is refused another project's chat named by a bare alias, and takes its own, under any name", () => {
    refused("cron.add", { target: "bsession" });
    refused("cron.add", { sessionKey: A_KEY, chat: { alias: "bsession" } });
    allowed("cron.add", { target: "asession" });
    // An alias no chat answers to is nobody's, and a plain word is not a chat.
    refused("cron.add", { target: "nosuchalias" });
    allowed("cron.add", { sessionKey: A_KEY, mode: "nosuchalias" });
  });
});

describe("a method on no list that names an entity by its id", () => {
  it("reaches its own project's, and not another's, under any name", () => {
    allowed("agents.update", { who: "job-a" });
    refused("agents.update", { who: "job-b" });
    refused("agents.update", { steps: [{ run: "flow-b-1" }] });
    refused("agents.update", { sessionKey: A_KEY, flow: "flow-b-1" });
    // An agent the Default Project holds, named by an app in another project.
    refused("agents.update", { sessionKey: A_KEY, agent: "main" });
  });

  it("reaches an entity both projects hold, and an unlinked id beside a chat of its own", () => {
    allowed("teams.update", { team: "team-shared" });
    allowed("teams.update", { sessionKey: A_KEY, note: "abc-123-xyz" });
  });

  it("is refused a project's id under any name, another's or `all`, and takes its own", () => {
    refused("sessions.patch", { sessionKey: A_KEY, scope: PROJECT_B });
    refused("sessions.patch", { sessionKey: A_KEY, filter: { in: [PROJECT_A, PROJECT_B] } });
    allowed("sessions.patch", { sessionKey: A_KEY, scope: PROJECT_A });
    refused("sessions.patch", { sessionKey: A_KEY, projectId: "all" });
  });
});

describe("a request that asks for every project", () => {
  it("is refused by the flag, wherever it sits and however it is spelled", () => {
    refused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true });
    refused("sidebar.chats.list", { projectId: PROJECT_A, allProjects: "true" });
    refused("sidebar.chats.list", { projectId: PROJECT_A, filter: { includeAllChats: 1 } });
    refused("sidebar.chats.list", { projectId: PROJECT_A, ALLPROJECTS: true });
    allowed("sidebar.chats.list", { projectId: PROJECT_A, allProjects: false });
  });
});

describe("a request too large to read whole", () => {
  it("is refused rather than read in part", () => {
    refused("cron.add", { target: A_KEY, keys: Array.from({ length: 300 }, (_, i) => `agent:main:dashboard:k${i}`) });
    refused("cron.add", { target: A_KEY, ids: Array.from({ length: 60 }, (_, i) => `entity-${i}`) });
    let deep: unknown = A_KEY;
    for (let i = 0; i < 20; i += 1) {
      deep = { next: deep };
    }
    refused("cron.add", deep);
    refused("cron.add", { target: A_KEY, rows: Array.from({ length: 600 }, () => 1) });
  });

  it("reads a long text as text, not as an id", () => {
    allowed("cron.add", { target: A_KEY, note: "x".repeat(400) });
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
    const answer = appProjectScope("agents.update", { sessionKey: A_KEY, who: "job-a" }, inA, failing);
    expect(answer.ok).toBe(false);
  });
});

describe("the reads that cover every project", () => {
  it("are pinned to the app's project, and pinning counts as naming it", () => {
    expect(Object.keys(APP_PROJECT_PINS).toSorted()).toEqual([
      "job.list",
      "journal.query",
      "session_index.list",
      "session_index.search",
      "sessions.create",
    ]);
    expect(scope("session_index.search", { query: "salary" })).toEqual({
      ok: true,
      params: { query: "salary", projectId: PROJECT_A },
    });
    refused("session_index.search", { query: "salary", projectId: PROJECT_B });
  });
});

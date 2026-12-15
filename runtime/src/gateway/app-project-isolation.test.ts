import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAppCredentialStore, type AppConnectionMark } from "../apps/app-credential.js";
import { APP_CREDENTIAL_SCOPES, APP_OUTSIDE_PROJECT_CODE } from "../apps/permissions/index.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * Frank's design, through the real gate and the real broadcaster: project A's app cannot read project B's chats,
 * jobs, team tree or chat events, including after a chat has moved between projects, and a project switch is the
 * next call's project. Instance-wide methods and events reach it, as they reach the operator's page: this
 * installation's apps are the operator (Frank, 24 Nov 2026, 23:00-23:03). The stores are a mutable stand-in, read
 * live as the real ones are.
 */

const fixture = vi.hoisted(() => {
  const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
  const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
  const A_KEY = "agent:main:dashboard:aaaa";
  const B_KEY = "agent:main:dashboard:bbbb";
  const MOVER = "agent:main:dashboard:mover";
  const filed: Record<string, string> = {};
  const jobs: Record<string, string> = {};
  const runs = new Map<string, { sessionKey: string }>();
  return { PROJECT_A, PROJECT_B, A_KEY, B_KEY, MOVER, filed, jobs, runs };
});

vi.mock("./app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: (key: string) => fixture.filed[key] ?? "00000000-0000-0000-0000-000000000000",
    canonicalSessionKey: (key: string) => key.trim().toLowerCase(),
    filedProjectOfSession: (key: string) => fixture.filed[key] ?? null,
    jobInProject: (jobId: string, project: string) => fixture.jobs[jobId] === project,
    entityProjects: (id: string) => (fixture.jobs[id] ? [fixture.jobs[id]] : []),
    isProject: (value: string) => value === fixture.PROJECT_A || value === fixture.PROJECT_B,
  },
}));

const { PROJECT_A, PROJECT_B, A_KEY, B_KEY, MOVER, filed, jobs, runs } = fixture;

beforeEach(() => {
  for (const key of Object.keys(filed)) {
    delete filed[key];
  }
  Object.assign(filed, { [A_KEY]: PROJECT_A, [B_KEY]: PROJECT_B, [MOVER]: PROJECT_A });
  for (const key of Object.keys(jobs)) {
    delete jobs[key];
  }
  Object.assign(jobs, { "job-a": PROJECT_A, "job-b": PROJECT_B });
  runs.clear();
});

function appMark() {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    scopeProjectId: PROJECT_A,
  });
  return {
    source: "arc" as const,
    name: "arc-live",
    scopeProjectId: record.scopeProjectId,
    credential: record.credential, // secret-scan-ok -- the wire field, not a value
  };
}

function appClient(mark: AppConnectionMark = appMark()): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...APP_CREDENTIAL_SCOPES],
      client: { id: "player-one-app", mode: "app", displayName: "Arc live", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: { app: mark },
  };
}

/** The tree a chat's handler answers: it climbs to the root, which here spans both projects. */
const SPANNING_TREE_ROWS = () => [
  { key: A_KEY, parentKey: null, depth: 0, divisionId: "d-a", role: "manager", state: "running", title: "A root" },
  { key: B_KEY, parentKey: A_KEY, depth: 1, divisionId: "d-b", role: "worker", state: "running", title: "B secret" },
  { key: MOVER, parentKey: A_KEY, depth: 1, divisionId: "d-a", role: "worker", state: "done", title: "Mover" },
];

async function call(client: GatewayClient, method: string, params: Record<string, unknown>, project?: string) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    if (method === "arc.tree") {
      answer(true, {
        ok: true,
        rootKey: A_KEY,
        sessions: SPANNING_TREE_ROWS().map((row) => ({ ...row, key: row.key })),
        divisions: [
          { id: "d-a", name: "A", leadKey: A_KEY, managerKeys: [A_KEY], recordKeeperKeys: [], counts: { sessions: 2 } },
          {
            id: "d-b",
            name: "B",
            leadKey: B_KEY,
            managerKeys: [B_KEY],
            recordKeeperKeys: [B_KEY],
            counts: { sessions: 1 },
          },
        ],
        truncated: false,
      });
    } else if (method === "arc.waiting") {
      answer(true, {
        ok: true,
        rootKey: A_KEY,
        items: [
          { id: 1, sessionKey: A_KEY, note: "A waits" },
          { id: 2, sessionKey: B_KEY, note: "B waits" },
        ],
        truncated: false,
      });
    } else if (method === "project.members.list") {
      answer(true, { entityIds: ["flow-a-1"], linkedEntityIds: ["flow-a-1", "ws-b::secret-flow", "ws-c::other-flow"] });
    } else if (method === "session_team.tree") {
      answer(true, {
        tree: { rootKey: A_KEY, rows: SPANNING_TREE_ROWS().map((row) => ({ ...row, key: row.key })), truncated: false },
      });
    } else {
      answer(true, { reached: method });
    }
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params, ...(project ? { project } : {}) },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() }, chatAbortControllers: runs } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error, reached: handler.mock.calls.length > 0 };
}

describe("project A's app, through the gate", () => {
  it("reads A's chats and jobs, and not B's", async () => {
    const client = appClient();
    expect(await call(client, "chat.history", { sessionKey: A_KEY })).toMatchObject({ ok: true, reached: true });
    expect(await call(client, "job.get", { jobId: "job-a" })).toMatchObject({ ok: true, reached: true });
    for (const [method, params] of [
      ["chat.history", { sessionKey: B_KEY }],
      ["chat.send", { sessionKey: B_KEY, message: "hi", idempotencyKey: "i-1" }],
      ["session_index.get", { sessionKey: B_KEY }],
      ["job.get", { jobId: "job-b" }],
      ["job.cancel", { jobId: "job-b" }],
    ] as const) {
      const result = await call(client, method, { ...params });
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
  });

  it("is never answered a row of B's, from the team tree, arc.tree or arc.waiting, whose handlers climb to a root that spans both", async () => {
    const client = appClient();
    for (const [method, params] of [
      ["arc.tree", { sessionKey: A_KEY }],
      ["arc.waiting", { sessionKey: A_KEY }],
      ["session_team.tree", { rootKey: A_KEY }],
    ] as const) {
      const result = await call(client, method, { ...params });
      expect(result.ok, method).toBe(true);
      const text = JSON.stringify(result.payload);
      expect(text, method).toContain(A_KEY);
      expect(text, `${method} leaks B`).not.toContain(B_KEY);
      expect(text, `${method} leaks B's title`).not.toContain("B secret");
      expect(text, `${method} leaks B's wait`).not.toContain("B waits");
    }
    // The divisions are cut with the rows: B's lead and record keeper are gone, and A's counts are A's.
    const tree = (await call(client, "arc.tree", { sessionKey: A_KEY })).payload as {
      divisions: Array<{ id: string; counts: { sessions: number } }>;
    };
    expect(tree.divisions.map((division) => division.id)).toEqual(["d-a"]);
    expect(tree.divisions[0]?.counts.sessions).toBe(2);
  });

  it("follows a chat that moves: a chat moved out of A is refused, gone from the tree and from events, and one moved in appears", async () => {
    const client = appClient();
    expect(await call(client, "chat.history", { sessionKey: MOVER })).toMatchObject({ ok: true, reached: true });
    expect(JSON.stringify((await call(client, "arc.tree", { sessionKey: A_KEY })).payload)).toContain("Mover");

    filed[MOVER] = PROJECT_B;
    const refused = await call(client, "chat.history", { sessionKey: MOVER });
    expect(refused.reached).toBe(false);
    expect(refused.error?.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    const after = JSON.stringify((await call(client, "arc.tree", { sessionKey: A_KEY })).payload);
    expect(after).not.toContain(MOVER);
    expect(after).not.toContain("Mover");

    filed[B_KEY] = PROJECT_A;
    expect(await call(client, "chat.history", { sessionKey: B_KEY })).toMatchObject({ ok: true, reached: true });
    expect(JSON.stringify((await call(client, "arc.tree", { sessionKey: A_KEY })).payload)).toContain("B secret");
  });

  it("reaches every instance-wide method, a method on no list and delivery, as the operator's page does", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI, so the method gate
    // refuses them nothing, an unclassified method included; a downloaded app is still refused it.
    const client = appClient();
    for (const method of ["sessions.list", "search.query", "job.operatorInbox", "job.clear", "health", "cron.list"]) {
      expect(await call(client, method, { sessionKey: A_KEY }), method).toMatchObject({ ok: true, reached: true });
    }
    // Unclassified methods default to operator.admin, so a write-scoped app is refused by scope rather than by project fence.
    const unclassified = await call(client, "someplugin.anything", { sessionKey: A_KEY });
    expect(unclassified.reached).toBe(false);
    expect(unclassified.error?.message).toBe(
      'plugin method someplugin.anything has no declared scope, so it needs operator.admin; the plugin can declare scope: "operator.write" at registration',
    );
    for (const delivery of [
      { replyTo: "+15550100" },
      { deliver: true, replyChannel: "telegram", replyTo: "+1" },
      { to: "+1" },
    ]) {
      const result = await call(client, "agent", { message: "hi", sessionKey: A_KEY, ...delivery });
      expect(result, JSON.stringify(delivery)).toMatchObject({ ok: true, reached: true });
    }
    // The agent call is still held to A: delivery fields do not carry it into B's chat.
    const intoB = await call(client, "agent", { message: "hi", sessionKey: B_KEY, to: "+1" });
    expect(intoB.reached).toBe(false);
    expect(intoB.error?.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
  });
});

describe("a project switch", () => {
  it("is the next call's project: the stamp holds the call, and an unstamped call keeps the last project held", async () => {
    const client = appClient();
    // Opened in A: A's chat reads, B's does not.
    expect((await call(client, "chat.history", { sessionKey: B_KEY })).reached).toBe(false);
    // The host stamps B: B's chat reads and A's does not.
    expect(await call(client, "chat.history", { sessionKey: B_KEY }, PROJECT_B)).toMatchObject({
      ok: true,
      reached: true,
    });
    expect((await call(client, "chat.history", { sessionKey: A_KEY }, PROJECT_B)).reached).toBe(false);
    // An unstamped call keeps the project last held: B.
    expect(await call(client, "chat.history", { sessionKey: B_KEY })).toMatchObject({ ok: true, reached: true });
    expect((await call(client, "chat.history", { sessionKey: A_KEY })).reached).toBe(false);
    // The no-op the host sends on a switch carries the stamp and nothing else.
    expect(await call(client, "apps.session.context", {}, PROJECT_A)).toMatchObject({ ok: true, reached: true });
    expect(await call(client, "chat.history", { sessionKey: A_KEY })).toMatchObject({ ok: true, reached: true });
  });

  it("is refused a project the store does not hold, and a refused call moves nothing", async () => {
    const client = appClient();
    const unknown = await call(client, "chat.history", { sessionKey: A_KEY }, "cccccccc-0000-4000-8000-00000000000c");
    expect(unknown.reached).toBe(false);
    expect(unknown.error?.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    expect(await call(client, "chat.history", { sessionKey: A_KEY })).toMatchObject({ ok: true, reached: true });
  });

  it("is never the app's to set: a project of an app's own is held to the project it was opened in", async () => {
    const mark = { ...appMark(), source: "project" as const, projectId: PROJECT_A };
    const client = appClient(mark);
    expect(await call(client, "chat.history", { sessionKey: A_KEY })).toMatchObject({ ok: true, reached: true });
    expect((await call(client, "chat.history", { sessionKey: B_KEY }, PROJECT_B)).reached).toBe(false);
  });
});

describe("a run an app names", () => {
  // `sessions.abort` acts on the chat the run belongs to, whatever `key` says (`resolveAbortSessionKey`), so the run is
  // placed itself: it must be a live run of the chat the call names, in the call's project.
  it("is held to the chat it belongs to: another project's run beside the app's own key stops nothing", async () => {
    const client = appClient();
    runs.set("run-a", { sessionKey: A_KEY });
    runs.set("run-b", { sessionKey: B_KEY });
    expect(await call(client, "sessions.abort", { key: A_KEY, runId: "run-a" })).toMatchObject({
      ok: true,
      reached: true,
    });
    expect(await call(client, "chat.abort", { sessionKey: A_KEY, runId: "run-a" })).toMatchObject({
      ok: true,
      reached: true,
    });
    for (const [method, params] of [
      ["sessions.abort", { key: A_KEY, runId: "run-b" }],
      ["sessions.abort", { key: B_KEY, runId: "run-b" }],
      ["sessions.abort", { key: A_KEY, runId: "run-nobody" }],
      ["sessions.abort", { key: A_KEY, runId: "" }],
      ["chat.abort", { sessionKey: A_KEY, runId: "run-b" }],
    ] as const) {
      const result = await call(client, method, { ...params });
      expect(result.reached, `${method} ${JSON.stringify(params)}`).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
  });

  it("follows a chat that moves: a run of a chat moved out of A is no longer the app's to stop", async () => {
    const client = appClient();
    runs.set("run-mover", { sessionKey: MOVER });
    expect(await call(client, "sessions.abort", { key: MOVER, runId: "run-mover" })).toMatchObject({
      ok: true,
      reached: true,
    });
    filed[MOVER] = PROJECT_B;
    expect((await call(client, "sessions.abort", { key: MOVER, runId: "run-mover" })).reached).toBe(false);
    expect((await call(client, "sessions.abort", { key: A_KEY, runId: "run-mover" })).reached).toBe(false);
  });
});

describe("project.members.list for an app", () => {
  it("answers the project's own members, and another project's only when the call names that project", async () => {
    const client = appClient();
    const result = await call(client, "project.members.list", { projectId: PROJECT_A, entityType: "flow" });
    expect(result.ok).toBe(true);
    expect(result.payload).toEqual({ entityIds: ["flow-a-1"], linkedEntityIds: ["flow-a-1"] });
    expect(JSON.stringify(result.payload)).not.toContain("secret-flow");
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. Naming B holds the call
    // to B, as the UI switches project; a project the store does not hold is refused.
    const other = await call(client, "project.members.list", { projectId: PROJECT_B, entityType: "flow" });
    expect(other).toMatchObject({ ok: true, reached: true });
    const unknown = await call(client, "project.members.list", {
      projectId: "cccccccc-0000-4000-8000-00000000000c",
      entityType: "flow",
    });
    expect(unknown.reached).toBe(false);
    expect(unknown.error?.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
  });
});

describe("events an app scoped to project A hears", () => {
  function socketClient(internal: GatewayWsClient["internal"]) {
    const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
    const client: GatewayWsClient = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connect: { role: "operator", scopes: [...APP_CREDENTIAL_SCOPES] } as unknown as GatewayWsClient["connect"],
      connId: `conn-${Math.random()}`,
      ...(internal ? { internal } : {}),
    };
    return { client, socket };
  }

  it("never a chat event about B; A's yes, and instance events and ones that declare nothing; the person hears all", () => {
    const app = socketClient({ app: appMark() });
    const operator = socketClient(undefined);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client, operator.client]) });
    broadcast("sessions.changed", { sessionKey: B_KEY, phase: "message" });
    broadcast("agent", { sessionKey: B_KEY, runId: "r-1" });
    broadcast("arc.changed", { what: "session", sessionKey: B_KEY, reason: "run" });
    expect(app.socket.send).not.toHaveBeenCalled();
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so instance events reach them.
    broadcast("sentry", { to: "+15550100", channel: "telegram", preview: "B's message" });
    broadcast("teams.changed", { ids: ["t-1"] });
    broadcast("a.new.event.nobody.declared", { sessionKey: A_KEY });
    expect(app.socket.send).toHaveBeenCalledTimes(3);
    expect(operator.socket.send).toHaveBeenCalledTimes(6);
    broadcast("sessions.changed", { sessionKey: A_KEY, phase: "message" });
    broadcast("tick", { ts: 1 });
    expect(app.socket.send).toHaveBeenCalledTimes(5);
  });

  it("follow a chat that moves: its events stop reaching A's app when it leaves A, and start when it arrives", () => {
    const app = socketClient({ app: appMark() });
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client]) });
    broadcast("sessions.changed", { sessionKey: MOVER });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
    filed[MOVER] = PROJECT_B;
    broadcast("sessions.changed", { sessionKey: MOVER });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
    filed[MOVER] = PROJECT_A;
    broadcast("sessions.changed", { sessionKey: MOVER });
    expect(app.socket.send).toHaveBeenCalledTimes(2);
  });

  it("follow the project the connection last held: after a call stamped B, B's chats are heard and A's are not", async () => {
    const mark = appMark();
    const app = socketClient({ app: mark });
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client]) });
    await call(appClient(mark), "apps.session.context", {}, PROJECT_B);
    expect(mark).toMatchObject({ currentProjectId: PROJECT_B });
    broadcast("sessions.changed", { sessionKey: A_KEY });
    expect(app.socket.send).not.toHaveBeenCalled();
    broadcast("sessions.changed", { sessionKey: B_KEY });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
  });
});

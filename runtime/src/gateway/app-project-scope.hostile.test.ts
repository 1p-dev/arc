import { describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { APP_CREDENTIAL_SCOPES, APP_OUTSIDE_PROJECT_CODE } from "../apps/permissions/index.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

/**
 * Project scope through the real gate and the real broadcaster (decision D-eb4868af24c2, 23 Nov 2026): an app
 * opened in project A is refused project B's sessions before any handler, a read that names no project reaches the
 * handler pinned to A, and an event about a B session never reaches the app's socket. An instance-wide method or
 * event reaches it as it reaches the operator's page: this installation's apps are the operator (Frank, 24 Nov 2026,
 * 23:00-23:03). The rules themselves are pinned one by one in `apps/permissions/project-fence.hostile.test.ts`; this
 * holds the wiring.
 */

const fixture = vi.hoisted(() => {
  const PROJECT_A = "aaaaaaaa-0000-4000-8000-00000000000a";
  const PROJECT_B = "bbbbbbbb-0000-4000-8000-00000000000b";
  const A_KEY = "agent:main:dashboard:aaaa";
  const B_KEY = "agent:main:dashboard:bbbb";
  const filed: Record<string, string> = { [A_KEY]: PROJECT_A, [B_KEY]: PROJECT_B };
  return { PROJECT_A, PROJECT_B, A_KEY, B_KEY, filed };
});

vi.mock("./app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: (key: string) => fixture.filed[key] ?? "00000000-0000-0000-0000-000000000000",
    canonicalSessionKey: (key: string) => key.trim().toLowerCase(),
    jobInProject: () => false,
    // A flow each, as the link table holds them.
    entityProjects: (id: string) => ({ "flow-a": [fixture.PROJECT_A], "flow-b": [fixture.PROJECT_B] })[id] ?? [],
    isProject: (value: string) => value === fixture.PROJECT_A || value === fixture.PROJECT_B,
  },
}));

const { PROJECT_A, A_KEY, B_KEY } = fixture;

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

function appClient(): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...APP_CREDENTIAL_SCOPES],
      client: { id: "player-one-app", mode: "app", displayName: "Arc live", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: { app: appMark() },
  };
}

async function call(method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    answer(true, { reached: method });
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params },
    respond,
    client: appClient(),
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, , error] = respond.mock.calls[0] ?? [];
  const seen = handler.mock.calls[0]?.[0] as { params?: unknown; req?: { params?: unknown } } | undefined;
  return { ok, error, reached: seen !== undefined, params: seen?.params, reqParams: seen?.req?.params };
}

describe("an app scoped to project A at the gate", () => {
  it("is refused project B's tree and sessions before any handler", async () => {
    for (const [method, params] of [
      ["session_team.tree", { rootKey: B_KEY }],
      ["sessions.send", { key: B_KEY, message: "hi" }],
      ["chat.send", { sessionKey: B_KEY, message: "hi", idempotencyKey: "i-1" }],
      ["agent", { message: "hi", agentId: "main" }],
      ["journal.query", { project: "all" }],
    ] as const) {
      const result = await call(method, { ...params });
      expect(result.reached, method).toBe(false);
      expect(result.ok, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
  });

  it("reaches its own sessions", async () => {
    expect(await call("sessions.send", { key: A_KEY, message: "hi" })).toMatchObject({ ok: true, reached: true });
    expect(await call("session_team.tree", { rootKey: A_KEY })).toMatchObject({ ok: true, reached: true });
  });

  it("hands the handler a read that names no project pinned to A, in params and in the request alike", async () => {
    const journal = await call("journal.query", { limit: 5 });
    expect(journal).toMatchObject({ ok: true, reached: true });
    expect(journal.params).toEqual({ limit: 5, project: PROJECT_A });
    expect(journal.reqParams).toEqual({ limit: 5, project: PROJECT_A });
    const index = await call("session_index.list", {});
    expect(index.params).toEqual({ projectId: PROJECT_A });
  });
});

describe("a method on no list, through the gate", () => {
  // `teams.update` is a classified write method that is instance-wide in the registry: it holds nothing to a project,
  // so it reaches this installation's app whatever it names (Frank, 24 Nov 2026, 23:00-23:03: this installation's
  // apps are the operator, like the UI). A method no list classifies defaults to operator.admin, so a write-scoped app
  // is refused by scope (`missing scope: operator.admin`).
  it("reaches an instance-wide write method whatever it names, while unclassified methods require operator.admin", async () => {
    for (const params of [{ target: A_KEY }, { team: "flow-a" }, { sessionKey: A_KEY, projectId: PROJECT_A }, {}]) {
      expect(await call("teams.update", { ...params }), JSON.stringify(params)).toMatchObject({
        ok: true,
        reached: true,
      });
    }
    const unclassified = await call("someplugin.anything", { target: A_KEY });
    expect(unclassified.reached).toBe(false);
    expect(unclassified.error?.message).toBe(
      'plugin method someplugin.anything has no declared scope, so it needs operator.admin; the plugin can declare scope: "operator.write" at registration',
    );
  });

  it("is, for a project-scoped method, refused another project's chat, flow or id named anywhere beside its own chat", async () => {
    for (const extra of [
      { target: B_KEY },
      { nested: { deep: [{ somewhere: B_KEY }] } },
      { team: "flow-b" },
      { scope: fixture.PROJECT_B },
      { allProjects: true },
    ]) {
      const result = await call("chat.send", { sessionKey: A_KEY, message: "hi", ...extra });
      expect(result.reached, JSON.stringify(extra)).toBe(false);
      expect(result.error?.details, JSON.stringify(extra)).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
    expect(await call("chat.send", { sessionKey: A_KEY, message: "hi", team: "flow-a" })).toMatchObject({
      ok: true,
      reached: true,
    });
  });

  it("reaches a method with no project scope whatever the request names, as the operator's page does", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator.
    for (const [method, params] of [
      ["sessions.list", { keys: [A_KEY] }],
      ["search.query", { q: "x", projectId: PROJECT_A }],
      ["job.clear", {}],
      ["project.link", { projectId: PROJECT_A, entityType: "job", entityId: "job-b" }],
      ["memory_accounts.set_place", { sessionKey: A_KEY }],
    ] as const) {
      expect(await call(method, { ...params }), method).toMatchObject({ ok: true, reached: true });
    }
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

  it("never sessions.changed or arc.changed about a B session; A's, yes; the person hears both", () => {
    const app = socketClient({ app: appMark() });
    const operator = socketClient(undefined);
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({
      clients: new Set([app.client, operator.client]),
    });
    broadcast("sessions.changed", { sessionKey: B_KEY, phase: "message" });
    broadcast("arc.changed", { what: "session", sessionKey: B_KEY, reason: "run" });
    broadcastToConnIds("sessions.changed", { sessionKey: B_KEY }, new Set([app.client.connId]));
    expect(app.socket.send).not.toHaveBeenCalled();
    expect(operator.socket.send).toHaveBeenCalledTimes(2);
    broadcast("sessions.changed", { sessionKey: A_KEY, phase: "message" });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
  });

  it("never an agent event with no session key, but projects.updated; the person hears both", () => {
    const app = socketClient({ app: appMark() });
    const operator = socketClient(undefined);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client, operator.client]) });
    broadcast("agent", { runId: "r-1", stream: "assistant" });
    expect(app.socket.send).not.toHaveBeenCalled();
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, so an instance event reaches them.
    broadcast("projects.updated", { projectId: PROJECT_A });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
    expect(operator.socket.send).toHaveBeenCalledTimes(2);
  });
});

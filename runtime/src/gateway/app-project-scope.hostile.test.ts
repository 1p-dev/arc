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
 * handler pinned to A, and an event about a B session never reaches the app's socket. The rules themselves are
 * pinned one by one in `apps/permissions/project-fence.hostile.test.ts`; this holds the wiring.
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

  it("never an agent event with no session key, or projects.updated; the person hears both", () => {
    const app = socketClient({ app: appMark() });
    const operator = socketClient(undefined);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client, operator.client]) });
    broadcast("agent", { runId: "r-1", stream: "assistant" });
    broadcast("projects.updated", { projectId: PROJECT_A });
    expect(app.socket.send).not.toHaveBeenCalled();
    expect(operator.socket.send).toHaveBeenCalledTimes(2);
  });
});

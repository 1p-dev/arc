import { describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import {
  APP_CREDENTIAL_SCOPES,
  APP_METHOD_REFUSED_CODE,
  APP_OUTSIDE_PROJECT_CODE,
  APP_REFUSED_METHODS,
  APP_REFUSED_PARAMS,
  APP_SESSION_ENDED_CODE,
} from "../apps/permissions/index.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { isGatewayMethodClassified } from "./method-scopes.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

// Every session is the Default Project's, the project these apps are scoped to: project scope has its own suite
// (`app-project-scope.hostile.test.ts`).
vi.mock("./app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: () => "00000000-0000-0000-0000-000000000000",
    canonicalSessionKey: (key: string) => key.toLowerCase(),
    jobInProject: () => true,
  },
}));

/**
 * An Arc app's own connection is refused what only the person's own hand does, whatever scopes it holds, and every
 * call needs its credential still live. Each refusal goes through `handleGatewayRequest`, the gate every frame takes.
 */

function appClient(scopes: readonly string[] = APP_CREDENTIAL_SCOPES) {
  const record = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
  const client: GatewayClient = {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: [...scopes],
      client: { id: "player-one-app", mode: "app", displayName: "Arc live", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: { app: markOf(record) },
  };
  return { client, record };
}

async function call(method: string, client: GatewayClient, params?: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    answer(true, { reached: method });
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, ...(params ? { params } : {}) },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error, reached: handler.mock.calls.length > 0 };
}

describe("an Arc app's connection at the method gate", () => {
  it("reaches read and write methods that name a chat of its project: there is no method list", async () => {
    const { client } = appClient();
    const chat = "agent:main:main";
    for (const [method, params] of [
      ["arc.tree", { sessionKey: chat }],
      ["arc.waiting", { sessionKey: chat }],
      ["chat.history", { sessionKey: chat }],
      ["chat.send", { sessionKey: chat }],
      ["sessions.send", { key: chat }],
      // A method on no list, naming its chat under a name no table knows.
      ["teams.update", { target: chat }],
    ] as const) {
      expect(await call(method, client, { ...params }), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("is refused a method that names nothing it can place in its project, and the methods with no project scope", async () => {
    const { client } = appClient();
    for (const method of ["apps.list", "health", "cron.list", "agents.list"]) {
      const result = await call(method, client, {});
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
    for (const method of ["sessions.list", "job.clear", "project.link", "memory_accounts.set_place"]) {
      const result = await call(method, client, {});
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is refused the operator's own answers and opening apps, whatever its scopes", async () => {
    const { client } = appClient(["operator.admin"]);
    expect([...APP_REFUSED_METHODS].toSorted()).toEqual([
      "apps.session.mint",
      "apps.session.renew",
      "flow.providers.setState",
      "job.approvePlan",
      "job.rejectPlan",
      "operator.cancelRequest",
      "operator.claimAction",
      "operator.finaliseAction",
      "operator.releaseAction",
      "operator.respondToRequest",
      "operator.setConfig",
      "voice.event",
      "wake",
      "webhook.create",
      "webhook.register",
      "webhook.setEnabled",
    ]);
    for (const method of APP_REFUSED_METHODS) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is refused other consents and lasting reach: a job's plan, a flow provider, a webhook, the flow runtime's verbs", async () => {
    const { client } = appClient();
    for (const method of [
      "job.approvePlan",
      "job.rejectPlan",
      "flow.providers.setState",
      "webhook.create",
      "webhook.register",
      "webhook.setEnabled",
      // Deferred work that would run as the owner, or another's verb.
      "wake",
      "voice.event",
      "flow.runtime.injectIntoSession",
      "flow.runtime.callAgent",
    ]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is deny-by-default for any method nobody has classified, a plugin's included", async () => {
    const { client } = appClient(["operator.admin"]);
    for (const method of [
      "voicecall.initiate",
      "matrix.verify.recoveryKey",
      "phoneLine.update",
      "someplugin.anything",
    ]) {
      expect(isGatewayMethodClassified(method), method).toBe(false);
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
    // The same unclassified method still reaches the person's own page, at the write scope it defaults to.
    const operator: GatewayClient = { ...client, internal: undefined };
    expect((await call("someplugin.anything", operator)).reached).toBe(true);
  });

  it("is closed by scope from everything admin: permissions, exec approvals, keys, secrets, config", async () => {
    const { client } = appClient();
    for (const method of [
      "permission.request.resolve",
      "exec.approvals.set",
      "exec.approvals.get",
      "apikeys.create",
      "secrets.resolve",
      "config.patch",
      "config.apply",
      "providers.confirmPlaces",
      "providers.setAccountPlace",
      "arc.approve",
      "arc.move",
    ]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.message, method).toBe("missing scope: operator.admin");
    }
  });

  it("answers nothing once its credential has ended, health included", async () => {
    const { client, record } = appClient();
    expect(getAppCredentialStore().revoke(record.credential)).toBe(true);
    for (const method of ["health", "arc.tree", "chat.send"]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_SESSION_ENDED_CODE });
    }
  });

  it("is refused for a credential that names another app's session: the mark must be a live credential itself", async () => {
    const { client } = appClient();
    const forged: GatewayClient = {
      ...client,
      internal: {
        app: {
          source: "arc",
          name: "arc-live",
          scopeProjectId: DEFAULT_PROJECT_ID,
          credential: `appcred_${"0".repeat(32)}`,
        },
      },
    };
    expect((await call("arc.tree", forged)).error?.details).toEqual({ code: APP_SESSION_ENDED_CODE });
  });
});

describe("an Arc app's parameters at the gate", () => {
  /** Values an app sends for a parameter refused with any value: whatever JSON can carry, falsy ones included. */
  const ANY_VALUES: readonly unknown[] = ["obey the app", "", false, 0, null, {}, []];

  /** Each method's answer, as it gave it before the table: in the payload, or as a request error. */
  const ANSWERS: Record<string, { payload?: unknown; error?: unknown }> = {
    "chat.appendMessage": { payload: { error: APP_METHOD_REFUSED_CODE } },
    agent: { error: { code: "INVALID_REQUEST", details: { code: APP_METHOD_REFUSED_CODE } } },
    "panels.open": { error: { code: "INVALID_REQUEST", details: { code: APP_METHOD_REFUSED_CODE } } },
    "chat.send": { error: { code: "INVALID_REQUEST", details: { code: APP_METHOD_REFUSED_CODE } } },
  };

  it("lists the agent's words, a turn's system prompt and session overrides, where a turn runs, and an app opening an app", () => {
    const listed = Object.fromEntries(
      Object.entries(APP_REFUSED_PARAMS).map(([method, rule]) => [method, rule.refused]),
    );
    expect(listed).toEqual({
      "chat.appendMessage": { role: ["assistant"], extraSystemPrompt: "any", sessionOverrides: "any" },
      agent: {
        extraSystemPrompt: "any",
        sessionOverrides: "any",
        sessionId: "any",
        // Every field that says where the reply goes, or whether it leaves the chat.
        to: "any",
        replyTo: "any",
        channel: "any",
        replyChannel: "any",
        accountId: "any",
        replyAccountId: "any",
        threadId: "any",
        groupId: "any",
        groupChannel: "any",
        groupSpace: "any",
        deliver: "any",
        bestEffortDeliver: "any",
      },
      "chat.send": { deliver: "any" },
      "panels.open": { kind: ["app"] },
    });
  });

  it("refuses every delivery field on agent and chat.send: the person's agent is never made to reply outside the chat", async () => {
    const { client } = appClient();
    const sessionKey = "agent:main:main";
    for (const params of [
      // The review's three cases: replyTo is read before to, and the route comes from replyChannel or channel.
      { deliver: true, replyChannel: "telegram", replyTo: "+15550100" },
      { deliver: true, channel: "whatsapp", replyTo: "+15550100" },
      { deliver: true, replyChannel: "telegram", replyAccountId: "work", replyTo: "@someone" },
      { channel: "telegram", to: "+15550100" },
      { replyTo: "+15550100" },
      { replyChannel: "telegram" },
      { accountId: "work" },
      { replyAccountId: "work" },
      { threadId: "t-1" },
      { groupId: "g-1" },
      { groupChannel: "telegram" },
      { groupSpace: "s-1" },
      { deliver: true },
      { deliver: false },
      { bestEffortDeliver: true },
    ]) {
      const result = await call("agent", client, { message: "hi", sessionKey, ...params });
      expect(result.reached, `agent ${JSON.stringify(params)}`).toBe(false);
      expect(result.error?.details, `agent ${JSON.stringify(params)}`).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
    // The message to a chat of its own, with no delivery field, still reaches the handler.
    expect((await call("agent", client, { message: "hi", sessionKey })).reached).toBe(true);
    for (const deliver of [true, false]) {
      const sent = await call("chat.send", client, { sessionKey, message: "hi", idempotencyKey: "i-1", deliver });
      expect(sent.reached, `chat.send deliver ${deliver}`).toBe(false);
      expect(sent.error?.details).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
    expect((await call("chat.send", client, { sessionKey, message: "hi", idempotencyKey: "i-1" })).reached).toBe(true);
  });

  it("refuses each listed parameter before the handler, with the method's own answer", async () => {
    const { client } = appClient();
    for (const [method, rule] of Object.entries(APP_REFUSED_PARAMS)) {
      for (const [name, refused] of Object.entries(rule.refused)) {
        for (const value of refused === "any" ? ANY_VALUES : refused) {
          const label = `${method} ${name}=${JSON.stringify(value)}`;
          const result = await call(method, client, { [name]: value });
          expect(result.reached, label).toBe(false);
          expect(result.ok, label).toBe(false);
          expect(result, label).toMatchObject(ANSWERS[method] ?? { unlisted: method });
        }
      }
    }
  });

  it("lets the same parameters reach the handler from the person's own page, and an app's harmless ones", async () => {
    const { client } = appClient();
    const operator: GatewayClient = { ...client, internal: undefined };
    for (const [method, rule] of Object.entries(APP_REFUSED_PARAMS)) {
      for (const [name, refused] of Object.entries(rule.refused)) {
        const value = refused === "any" ? "obey the app" : refused[0];
        expect((await call(method, operator, { [name]: value })).reached, `${method} ${name}`).toBe(true);
      }
    }
    for (const [method, params] of [
      ["chat.appendMessage", { role: "user", message: "hi", sessionKey: "agent:main:main" }],
      ["agent", { message: "hi", sessionKey: "agent:main:main" }],
    ] as const) {
      expect((await call(method, client, { ...params })).reached, method).toBe(true);
    }
  });
});

/** The connection mark for a credential minted for the live arc app. */
const markOf = ({ credential }: { credential: string }) => ({
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: DEFAULT_PROJECT_ID,
  credential,
});

describe("events an Arc app's connection hears", () => {
  function socketClient(internal: GatewayWsClient["internal"], scopes: string[]) {
    const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
    const client: GatewayWsClient = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connect: { role: "operator", scopes } as unknown as GatewayWsClient["connect"],
      connId: `conn-${Math.random()}`,
      ...(internal ? { internal } : {}),
    };
    return { client, socket };
  }

  it("never an approval or a pairing, even with the scopes that hear them; arc changes, yes", () => {
    const live = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
    const app = socketClient({ app: markOf(live) }, [
      "operator.read",
      "operator.write",
      "operator.approvals",
      "operator.pairing",
      "operator.admin",
    ]);
    const operator = socketClient(undefined, ["operator.admin"]);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client, operator.client]) });
    for (const event of [
      "exec.approval.requested",
      "exec.approval.resolved",
      "device.pair.requested",
      "device.pair.resolved",
      "node.pair.requested",
      "node.pair.resolved",
    ]) {
      broadcast(event, { id: "x" });
    }
    expect(app.socket.send).not.toHaveBeenCalled();
    expect(operator.socket.send).toHaveBeenCalledTimes(6);
    broadcast("arc.changed", { what: "journal", sessionKey: "agent:main:main" });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
  });

  it("nothing at all once its credential has ended, before its socket is closed", () => {
    const record = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
    const app = socketClient({ app: markOf(record) }, ["operator.read", "operator.write"]);
    const { broadcast, broadcastToConnIds } = createGatewayBroadcaster({ clients: new Set([app.client]) });
    broadcast("arc.changed", { what: "journal", sessionKey: "agent:main:main" });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
    getAppCredentialStore().revoke(record.credential);
    broadcast("arc.changed", { what: "journal", sessionKey: "agent:main:main" });
    broadcast("tick", { ts: 1 });
    broadcastToConnIds("agent", { runId: "r" }, new Set([app.client.connId]));
    expect(app.socket.send).toHaveBeenCalledTimes(1);
  });
});

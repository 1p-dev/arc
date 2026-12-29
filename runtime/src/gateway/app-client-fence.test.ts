import { describe, expect, it, vi } from "vitest";
import { getAppCredentialStore } from "../apps/app-credential.js";
import {
  APP_ANSWER_METHODS,
  APP_CREDENTIAL_SCOPES,
  APP_METHOD_REFUSED_CODE,
  APP_REFUSED_METHODS,
  APP_REFUSED_PARAMS,
  APP_SESSION_ENDED_CODE,
  APP_SESSION_METHODS,
  APP_STAMPED_PARAMS,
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
 * This installation's Arc app is the operator, like the UI (Frank, 24 Nov 2026, 23:00-23:03): its connection reaches
 * what its scopes allow, every call needs its credential still live, and its words are stamped as the app's. Each
 * case goes through `handleGatewayRequest`, the gate every frame takes. A downloaded app keeps every refusal
 * (`apps/permissions/gate.downloaded.test.ts`).
 */

function appClient(scopes: readonly string[] = APP_CREDENTIAL_SCOPES, mintedByOwner = false) {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    mintedByOwner,
  });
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
      ["arc.needs", { sessionKey: chat }],
      ["arc.records.list", { sessionKey: chat }],
      ["chat.history", { sessionKey: chat }],
      ["chat.send", { sessionKey: chat }],
      ["sessions.send", { key: chat }],
      ["apps.list", {}],
    ] as const) {
      expect(await call(method, client, { ...params }), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("reaches every instance-wide method, as the operator's page does: this installation's app is the operator", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: the project fence may scope a call to its project, never take authority away.
    const { client } = appClient();
    for (const method of [
      "apps.list",
      "health",
      "cron.list",
      "agents.list",
      "teams.update",
      "sessions.list",
      "job.clear",
      "project.link",
      "memory_accounts.set_place",
    ]) {
      for (const params of [{}, { sessionKey: "agent:main:main" }]) {
        expect(await call(method, client, params), method).toMatchObject({ ok: true, reached: true });
      }
    }
  });

  it("refuses a write-scoped app an unclassified method (defaults to operator.admin)", async () => {
    // Unclassified plugin methods fail closed to operator.admin; an admin client still reaches them below.
    const { client } = appClient();
    const refused = await call("someplugin.anything", client, {});
    expect(refused).toMatchObject({ ok: false, reached: false });
    expect(refused.error?.message).toBe(
      'plugin method someplugin.anything has no declared scope, so it needs operator.admin; the plugin can declare scope: "operator.write" at registration',
    );
  });

  it("answers the operator's requests: this installation's app answers as the operator, from that app", async () => {
    // Frank, 23 Nov 2026, 21:40-21:41: an answer from the org map app is his own, marked as from that app. "Explain
    // more" (Frank, 26 Nov 2026) is a press on the same card, so the app may press it as it may answer.
    const { client } = appClient();
    expect([...APP_ANSWER_METHODS].toSorted()).toEqual([
      "operator.cancelRequest",
      "operator.claimAction",
      "operator.discardHeldReply",
      "operator.dismissRequest",
      "operator.explainRequest",
      "operator.finaliseAction",
      "operator.markNoticesRead",
      "operator.releaseAction",
      "operator.replyToRequest",
      "operator.respondToRequest",
      "operator.retryHeldReply",
      "operator.undoDismiss",
    ]);
    for (const method of APP_ANSWER_METHODS) {
      expect(await call(method, client, { requestId: "r-1" }), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("is refused minting or renewing an app credential, even when an owner's device opened it", async () => {
    // The review of #206 (25 Nov 2026, P3 1): only the operator's own page opens an app, held at the gate as well as
    // by the UI's relay.
    const { client } = appClient(["operator.admin"], true);
    expect([...APP_SESSION_METHODS].toSorted()).toEqual(["apps.session.mint", "apps.session.renew"]);
    for (const method of APP_SESSION_METHODS) {
      const result = await call(method, client, { source: "arc", name: "arc-live" });
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("reaches the other consents when an owner's device opened it", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. The list bites only an
    // app that is not this installation's (`apps/permissions/gate.downloaded.test.ts`).
    const { client } = appClient(["operator.admin"], true);
    expect([...APP_REFUSED_METHODS].toSorted()).toEqual([
      "connections.bindCustomOAuthClient",
      "connections.vaultClients",
      "flow.providers.setState",
      "job.approvePlan",
      "job.rejectPlan",
      "operator.setConfig",
      "voice.event",
      "wake",
      "webhook.create",
      "webhook.register",
      "webhook.setEnabled",
    ]);
    for (const method of APP_REFUSED_METHODS) {
      expect(await call(method, client), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("reaches the operator's answers at the gate whoever minted it, at read and write", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. Each answer is the
    // write scope's, so the scope check passes either mark; the gate refuses neither.
    const owners = appClient(APP_CREDENTIAL_SCOPES, true).client;
    const notOwners = appClient(APP_CREDENTIAL_SCOPES, false).client;
    for (const method of [
      "operator.respondToRequest",
      "operator.explainRequest",
      "operator.cancelRequest",
      "operator.claimAction",
      "operator.finaliseAction",
      "operator.releaseAction",
    ]) {
      expect(await call(method, owners, { requestId: "r-1" }), method).toMatchObject({ ok: true, reached: true });
      expect(await call(method, notOwners, { requestId: "r-1" }), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("reaches other consents and lasting reach: a job's plan, a flow provider, a webhook, the flow runtime's verbs", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. Each is the write
    // scope's, which the app's credential holds.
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
      expect(await call(method, client), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("reaches the paired computer, its browser and the Trash's writes, as the operator's own page does", async () => {
    // Frank, 24 Nov 2026, 23:02: the operator's own apps are the operator. Downloaded third-party apps will be outside
    // by default, with per-app permissions; until then nothing here refuses an app these methods.
    const { client } = appClient();
    for (const [method, params] of [
      [
        "node.invoke",
        { nodeId: "sidekick-1", command: "system.run", params: { command: ["id"] }, idempotencyKey: "k" },
      ],
      ["browser.request", { method: "GET", path: "/tabs" }],
      ["node.pending.enqueue", { nodeId: "sidekick-1", type: "location.request" }],
      ["trash.move", { type: "chat", key: "agent:main:main" }],
      ["trash.restore", { type: "chat", key: "agent:main:main" }],
      ["trash.purge", { type: "chat", key: "agent:main:main" }],
      ["trash.cleanupAbsent", { type: "chat", key: "agent:main:main" }],
      ["trash.list", undefined],
    ] as const) {
      expect(await call(method, client, params ? { ...params } : undefined), method).toMatchObject({
        ok: true,
        reached: true,
      });
    }
  });

  it("reaches any method nobody has classified, a plugin's included, as the person's own page does", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI, so an unclassified
    // method reaches them at the scope it defaults to; a downloaded app is still refused it.
    const { client } = appClient(["operator.admin"]);
    const operator: GatewayClient = { ...client, internal: undefined };
    for (const method of ["someplugin.anything", "thirdparty.action"]) {
      expect(isGatewayMethodClassified(method), method).toBe(false);
      expect(await call(method, client), method).toMatchObject({ ok: true, reached: true });
      expect((await call(method, operator)).reached, method).toBe(true);
    }
    for (const method of ["voicecall.initiate", "matrix.verify.recoveryKey", "phoneLine.update"]) {
      expect(isGatewayMethodClassified(method), method).toBe(true);
      expect(await call(method, client), method).toMatchObject({ ok: true, reached: true });
      expect((await call(method, operator)).reached, method).toBe(true);
    }
  });

  it("is refused everything admin, which its credential never holds: permissions, exec approvals, keys, secrets, config", async () => {
    // Reach as the operator, never more than the read and write this credential holds: an admin method or an approval
    // is refused by its scope, before any handler, and never by the app fence.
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
      "providers.setAgentUse",
      "providers.useLimitReset",
      "providers.retarget",
      "providers.setBilling",
      "providers.setModelBilling",
      "routers.panel.status",
      "routers.panel.setManagementKey",
      "routers.panel.clearManagementKey",
      "routers.panel.signin",
      "routers.panel.nameAccounts",
      "routers.panel.sync",
      "routers.panel.rotateClientKey",
      "arc.approve",
      "arc.move",
    ]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.ok, method).toBe(false);
      expect(result.error?.details, method).not.toEqual({ code: APP_METHOD_REFUSED_CODE });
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
    "chat.send": { error: { code: "INVALID_REQUEST", details: { code: APP_METHOD_REFUSED_CODE } } },
  };
  /** A chat of the app's project, so a chat method's call passes the project fence and only the table is asked. */
  const IN_CHAT = { sessionKey: "agent:main:main" };

  it("stamps every app's words and provenance, and keeps a system prompt, overrides, billing and opening apps or pages for other apps", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI. Only the stamps that
    // mark an app's words as its own hold for them; the rest bites an app that is not this installation's.
    const listed = (table: typeof APP_REFUSED_PARAMS) =>
      Object.fromEntries(Object.entries(table).map(([method, rule]) => [method, rule.refused]));
    expect(listed(APP_STAMPED_PARAMS)).toEqual({
      "chat.appendMessage": { role: ["assistant"] },
      agent: { inputProvenance: "any", teamChat: "any" },
      "chat.send": { systemInputProvenance: "any", systemProvenanceReceipt: "any" },
    });
    expect(listed(APP_REFUSED_PARAMS)).toEqual({
      "chat.appendMessage": { extraSystemPrompt: "any", sessionOverrides: "any" },
      agent: { extraSystemPrompt: "any", sessionOverrides: "any" },
      "chat.send": { extraSystemPrompt: "any", sessionOverrides: "any" },
      "memory_accounts.set_place": { confirm: [true], place: ["automatic"] },
      "panels.open": { kind: ["app", "page"] },
    });
  });

  it("reaches agent and chat.send with delivery fields: this installation's app is the operator, whose page may deliver", async () => {
    // Frank, 24 Nov 2026, 23:02: an app's message is the operator talking. The PR 195 review's refusal of these
    // fields took that reach away, so it went with the rule; a downloaded app's permissions are later work.
    const { client } = appClient();
    const sessionKey = "agent:main:main";
    for (const params of [
      { deliver: true, replyChannel: "telegram", replyTo: "+15550100" },
      { channel: "telegram", to: "+15550100" },
      { replyAccountId: "work" },
      { bestEffortDeliver: true },
    ]) {
      const result = await call("agent", client, { message: "hi", sessionKey, ...params });
      expect(result.reached, `agent ${JSON.stringify(params)}`).toBe(true);
    }
    const sent = await call("chat.send", client, { sessionKey, message: "hi", idempotencyKey: "i-1", deliver: true });
    expect(sent.reached).toBe(true);
  });

  it("refuses each stamped parameter before the handler, with the method's own answer", async () => {
    const { client } = appClient();
    for (const [method, rule] of Object.entries(APP_STAMPED_PARAMS)) {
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

  it("lets this installation's app send a system prompt, overrides, a billing yes and an app to open", async () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI, and send what the
    // operator's page may; a downloaded app is still refused these (`apps/permissions/gate.downloaded.test.ts`).
    const { client } = appClient();
    for (const [method, rule] of Object.entries(APP_REFUSED_PARAMS)) {
      for (const [name, refused] of Object.entries(rule.refused)) {
        const value = refused === "any" ? "obey the app" : refused[0];
        const result = await call(method, client, { ...IN_CHAT, [name]: value });
        expect(result, `${method} ${name}`).toMatchObject({ ok: true, reached: true });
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
      ["chat.send", { sessionKey: "agent:main:main", message: "hi", idempotencyKey: "app-hi" }],
      ["memory_accounts.set_place", { id: "acct-1", place: "when-picked", confirm: false }],
    ] as const) {
      expect((await call(method, client, { ...params })).reached, method).toBe(true);
    }
  });
});

/** The connection mark for a credential minted for the live arc app. */
const markOf = ({ credential, mintedByOwner }: { credential: string; mintedByOwner?: true }) => ({
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: DEFAULT_PROJECT_ID,
  credential,
  ...(mintedByOwner ? { mintedByOwner } : {}),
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

  it("an approval or a pairing when its scopes hear them, as the operator's page does; arc changes, yes", () => {
    // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI.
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
    expect(app.socket.send).toHaveBeenCalledTimes(6);
    expect(operator.socket.send).toHaveBeenCalledTimes(6);
    broadcast("arc.changed", { what: "journal", sessionKey: "agent:main:main" });
    expect(app.socket.send).toHaveBeenCalledTimes(7);
  });

  it("no approval or pairing when its scopes do not hear them: read and write only", () => {
    const live = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
    const app = socketClient({ app: markOf(live) }, ["operator.read", "operator.write"]);
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([app.client]) });
    broadcast("exec.approval.requested", { id: "x" });
    broadcast("device.pair.requested", { id: "x" });
    expect(app.socket.send).not.toHaveBeenCalled();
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

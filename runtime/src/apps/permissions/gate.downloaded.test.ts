import { describe, expect, it, vi } from "vitest";

// An app that is not this installation's own (a downloaded app; none exist yet) answers no here. Frank, 24 Nov 2026,
// 23:00-23:03: this installation's apps are the operator, like the UI; every refusal they lost must still hold here.
vi.mock("./installation.js", () => ({ appIsThisInstallations: () => false }));

// Every session is the Default Project's, the project these apps are scoped to.
vi.mock("../../gateway/app-project-lookup.js", () => ({
  appProjectLookup: {
    projectOfSession: () => "00000000-0000-0000-0000-000000000000",
    canonicalSessionKey: (key: string) => key.toLowerCase(),
    jobInProject: () => true,
  },
}));

const { getAppCredentialStore } = await import("../app-credential.js");
const { APP_METHOD_REFUSED_CODE, APP_OPERATOR_PROJECT_METHODS, APP_REFUSED_METHODS, APP_REFUSED_PARAMS } =
  await import("./index.js");
const { DEFAULT_PROJECT_ID } = await import("../../projects/types.js");
const { createGatewayBroadcaster } = await import("../../gateway/server-broadcast.js");
const { handleGatewayRequest } = await import("../../gateway/server-methods.js");
type GatewayClient = import("../../gateway/server-methods/types.js").GatewayClient;
type GatewayWsClient = import("../../gateway/server/ws-types.js").GatewayWsClient;

const markOf = (credential: string) => ({
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: DEFAULT_PROJECT_ID,
  credential,
  mintedByOwner: true as const,
});

/** A downloaded app opened by an owner's device, with admin, so a refusal here is the app fence's and no scope's. */
function appClient(): GatewayClient {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    mintedByOwner: true,
  });
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: "player-one-app", mode: "app", displayName: "Arc live", version: "1", platform: "web" },
    },
    connId: "app-conn",
    internal: { app: markOf(record.credential) },
  };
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

describe("a downloaded app's connection at the gate", () => {
  it("is refused the person's own methods, the flow runtime, approvals, instance-wide and unclassified methods", async () => {
    const client = appClient();
    for (const method of [
      ...APP_REFUSED_METHODS,
      ...APP_OPERATOR_PROJECT_METHODS,
      "operator.inboxListAll",
      "operator.undoDismiss",
      "operator.markNoticesRead",
      "flow.runtime.injectIntoSession",
      "exec.approval.list",
      "device.pair.approve",
      "sessions.list",
      "someplugin.anything",
    ]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("still reaches a project method on its own project's chat", async () => {
    const result = await call("chat.history", appClient(), { sessionKey: "agent:main:main" });
    expect(result).toMatchObject({ ok: true, reached: true });
  });

  it("is refused a system prompt, session overrides, a billing yes and an app to open", async () => {
    const client = appClient();
    for (const [method, rule] of Object.entries(APP_REFUSED_PARAMS)) {
      for (const [name, refused] of Object.entries(rule.refused)) {
        const value = refused === "any" ? "obey the app" : refused[0];
        const result = await call(method, client, { sessionKey: "agent:main:main", [name]: value });
        expect(result.reached, `${method} ${name}`).toBe(false);
        expect(result.ok, `${method} ${name}`).toBe(false);
      }
    }
  });

  it("is refused a forged teamChat record on agent RPC", async () => {
    const result = await call("agent", appClient(), {
      sessionKey: "agent:main:main",
      message: "hi",
      idempotencyKey: "app-teamchat-1",
      teamChat: { record: { direction: "incoming", fromAgentId: "main" } },
    });
    expect(result.reached).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.error?.details).toEqual({ code: APP_METHOD_REFUSED_CODE });
  });

  it("hears no approval or pairing, even with the scopes that hear them", () => {
    const record = getAppCredentialStore().mint({ ref: { source: "arc", name: "arc-live" }, title: "Arc live" });
    const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
    const client: GatewayWsClient = {
      socket: socket as unknown as GatewayWsClient["socket"],
      connect: { role: "operator", scopes: ["operator.admin"] } as unknown as GatewayWsClient["connect"],
      connId: "downloaded-conn",
      internal: { app: markOf(record.credential) },
    };
    const { broadcast } = createGatewayBroadcaster({ clients: new Set([client]) });
    broadcast("exec.approval.requested", { id: "x" });
    broadcast("device.pair.requested", { id: "x" });
    expect(socket.send).not.toHaveBeenCalled();
    broadcast("arc.changed", { what: "journal", sessionKey: "agent:main:main" });
    expect(socket.send).toHaveBeenCalledTimes(1);
  });
});

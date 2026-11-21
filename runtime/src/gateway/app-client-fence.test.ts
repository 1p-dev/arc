import { describe, expect, it, vi } from "vitest";
import { APP_CREDENTIAL_SCOPES, getAppCredentialStore } from "../apps/app-credential.js";
import { APP_METHOD_REFUSED_CODE, APP_REFUSED_METHODS, APP_SESSION_ENDED_CODE } from "./app-client-fence.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { GatewayWsClient } from "./server/ws-types.js";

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
    internal: { app: { source: "arc", name: "arc-live", credential: record.credential } }, // secret-scan-ok -- the wire field, not a value
  };
  return { client, record };
}

async function call(method: string, client: GatewayClient) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean, payload?: unknown) => void }) => {
    answer(true, { reached: method });
  });
  await handleGatewayRequest({
    req: { type: "req", id: "1", method },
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
  it("reaches read and write methods as the person: no allow-list", async () => {
    const { client } = appClient();
    for (const method of ["arc.tree", "arc.waiting", "chat.history", "chat.send", "sessions.send", "apps.list"]) {
      expect(await call(method, client), method).toMatchObject({ ok: true, reached: true });
    }
  });

  it("is refused every approvals and pairing method, even holding admin, approvals and pairing scopes", async () => {
    const { client } = appClient(["operator.admin", "operator.approvals", "operator.pairing"]);
    for (const method of [
      "exec.approval.resolve",
      "exec.approval.list",
      "device.pair.approve",
      "device.pair.remove",
      "device.token.rotate",
      "device.token.revoke",
      "node.pair.approve",
      "channel.pair.approve",
      "a2a.pair.approve",
      "a2a.grant.revoke",
    ]) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is refused the operator's own answers and opening apps, whatever its scopes", async () => {
    const { client } = appClient(["operator.admin"]);
    expect([...APP_REFUSED_METHODS].toSorted()).toEqual([
      "apps.session.mint",
      "apps.session.renew",
      "operator.cancelRequest",
      "operator.claimAction",
      "operator.finaliseAction",
      "operator.releaseAction",
      "operator.respondToRequest",
      "operator.setConfig",
    ]);
    for (const method of APP_REFUSED_METHODS) {
      const result = await call(method, client);
      expect(result.reached, method).toBe(false);
      expect(result.error?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is closed by scope from everything admin: permissions, exec approvals, keys, secrets, config", async () => {
    const { client } = appClient();
    for (const method of [
      "permission.request.resolve",
      "exec.approvals.set",
      "exec.approvals.get",
      "apikeys.create",
      "apikeys.setSeatKeys",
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
      internal: { app: { source: "arc", name: "arc-live", credential: `appcred_${"0".repeat(32)}` } },
    };
    expect((await call("arc.tree", forged)).error?.details).toEqual({ code: APP_SESSION_ENDED_CODE });
  });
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
    const app = socketClient({ app: { source: "arc", name: "arc-live", credential: "appcred_x" } }, [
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
    broadcast("arc.changed", { what: "journal" });
    expect(app.socket.send).toHaveBeenCalledTimes(1);
  });
});

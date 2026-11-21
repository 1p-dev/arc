import { describe, expect, it, vi } from "vitest";
import { APP_CREDENTIAL_TTL_MS, createAppCredentialStore } from "../apps/app-credential.js";
import { APP_SESSION_ENDED_EVT } from "../apps/apps-log.js";
import { closeAppConnectionsWhenEnded } from "./app-connections.js";
import type { GatewayWsClient } from "./server/ws-types.js";

function socketClient(credential?: string, deviceId?: string) {
  const socket = { close: vi.fn() };
  const client = {
    socket,
    connId: `conn-${credential ?? deviceId}`,
    connect: { role: "operator", scopes: [], ...(deviceId ? { device: { id: deviceId } } : {}) },
    ...(credential ? { internal: { app: { source: "arc", name: "arc-live", credential } } } : {}),
  } as unknown as GatewayWsClient;
  return { client, socket };
}

describe("an Arc app's sockets when its credential ends", () => {
  it("closes exactly the ended app's sockets, for each way a credential ends, and logs once per ending", () => {
    let at = 0;
    const sessions = createAppCredentialStore({ now: () => at, startSweep: () => () => undefined });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const ref = { source: "arc" as const, name: "arc-live" };
    const revoked = sessions.mint({ ref, title: "t" });
    const byDevice = sessions.mint({ ref: { source: "arc", name: "pulse" }, title: "t", mintedByDeviceId: "dev-1" });
    const expiring = sessions.mint({ ref: { source: "arc", name: "other" }, title: "t" });
    const a = socketClient(revoked.credential);
    const b = socketClient(byDevice.credential);
    const c = socketClient(expiring.credential);
    const operator = socketClient(undefined, "dev-1");
    const clients = new Set([a.client, b.client, c.client, operator.client]);
    const stop = closeAppConnectionsWhenEnded(clients, { sessions, log });

    sessions.revoke(revoked.credential);
    expect(a.socket.close).toHaveBeenCalledWith(1008, "app session ended");
    expect(b.socket.close).not.toHaveBeenCalled();

    sessions.revokeForDevice("dev-1");
    expect(b.socket.close).toHaveBeenCalledTimes(1);
    // The operator's own socket is not an app's: closing it is `closeDeviceConnections`' business, not this.
    expect(operator.socket.close).not.toHaveBeenCalled();

    at += APP_CREDENTIAL_TTL_MS;
    sessions.sweep();
    expect(c.socket.close).toHaveBeenCalledTimes(1);

    expect(log.info.mock.calls.map(([fields]) => fields)).toEqual([
      { evt: APP_SESSION_ENDED_EVT, count: 1, reasons: "revoked", closed: 1 },
      { evt: APP_SESSION_ENDED_EVT, count: 1, reasons: "device-revoked", closed: 1 },
      { evt: APP_SESSION_ENDED_EVT, count: 1, reasons: "expired", closed: 1 },
    ]);

    // Undone with the gateway's state: an ending after that closes nothing and logs nothing.
    stop();
    const later = sessions.mint({ ref, title: "t" });
    const d = socketClient(later.credential);
    clients.add(d.client);
    sessions.revoke(later.credential);
    expect(d.socket.close).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledTimes(3);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { GatewayClient } from "./client";
import type { HelloPayload, ResponseFrame, ServerInfo } from "./types";

// A profile is stored per gateway and has to show which build that gateway is
// running. The gateway puts its build identity in the hello document's `server`
// block; the browser client is what carries it to the connection store, and the
// header reads it from there. The regression this guards is a field-by-field
// copy replacing the wholesale assignment and quietly dropping the new fields.

function helloWith(server: ServerInfo): ResponseFrame {
  const payload: HelloPayload = {
    type: "hello-ok",
    protocol: 3,
    server,
    features: { methods: [], events: [] },
    snapshot: { presence: [], health: { ok: true, agents: [] } },
    policy: { maxPayload: 1024, maxBufferedBytes: 2048, tickIntervalMs: 31_000 },
  };
  return { type: "res", id: "connect-1", ok: true, payload };
}

const clients: GatewayClient[] = [];

function connectedClient(server: ServerInfo): GatewayClient {
  const client = new GatewayClient();
  clients.push(client);
  // The handshake reply is the only path that populates server info; drive it
  // directly rather than standing up a socket, device identity and signing.
  (client as unknown as { _status: string })._status = "authenticating";
  (client as unknown as { handleConnectResponse: (res: ResponseFrame) => void }).handleConnectResponse(
    helloWith(server),
  );
  return client;
}

afterEach(() => {
  while (clients.length > 0) {
    clients.pop()?.disconnect();
  }
});

describe("gateway server info", () => {
  it("exposes the gateway's version, commit and build time from the handshake", () => {
    const client = connectedClient({
      version: "0.3.195",
      host: "gw.example.test",
      connId: "conn-1",
      commit: "c4665d9",
      builtAt: "2026-09-06T12:00:00.000Z",
    });

    expect(client.serverInfo?.version).toBe("0.3.195");
    expect(client.serverInfo?.commit).toBe("c4665d9");
    expect(client.serverInfo?.builtAt).toBe("2026-09-06T12:00:00.000Z");
    expect(client.status).toBe("connected");
  });

  it("connects to an older gateway that sends no build identity", () => {
    // The fields are additive, so a gateway predating them still connects and
    // the profile simply has nothing to show.
    const client = connectedClient({ version: "0.3.100", host: "old.example.test", connId: "conn-2" });

    expect(client.serverInfo?.version).toBe("0.3.100");
    expect(client.serverInfo?.commit).toBeUndefined();
    expect(client.serverInfo?.builtAt).toBeUndefined();
    expect(client.status).toBe("connected");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appConnectFrame, openAppSocket, type AppSocketStatusDetail } from "./app-socket";
import type { AppStatus } from "./app-frame-protocol";

const URL = "wss://arc.example.com/ws";
const CREDENTIAL = "appcred_" + "f".repeat(32);

class FakeSocket {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen: unknown = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: unknown = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop(code = 1006, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

/** Every call into browser storage (local or session) while the transport runs, which must stay empty. */
function watchStorage() {
  const methods = ["getItem", "setItem", "removeItem", "key", "clear"] as const;
  const spies = methods.map((name) => vi.spyOn(Storage.prototype, name));
  return {
    get touched() {
      return spies.flatMap((spy, i) => (spy.mock.calls as unknown[][]).map((args) => `${methods[i]}(${args.join(", ")})`));
    },
    restore() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

function harness() {
  const sockets: FakeSocket[] = [];
  const statuses: Array<[AppStatus, AppSocketStatusDetail]> = [];
  const events: Array<[string, unknown, number | undefined]> = [];
  let n = 0;
  const socket = openAppSocket({
    url: URL,
    credential: CREDENTIAL,
    onEvent: (event, payload, seq) => events.push([event, payload, seq]),
    onStatus: (status, detail) => statuses.push([status, detail]),
    createSocket: (url) => {
      const fake = new FakeSocket(url);
      sockets.push(fake);
      return fake as unknown as WebSocket;
    },
    newId: () => `id-${++n}`,
  });
  const last = () => sockets[sockets.length - 1];
  const handshake = (tickIntervalMs = 30_000) => {
    last().receive({ type: "event", event: "connect.challenge", payload: { nonce: "n-1" } });
    const connect = last().sent.at(-1) as { id: string };
    last().receive({ type: "res", id: connect.id, ok: true, payload: { type: "hello-ok", policy: { tickIntervalMs } } });
  };
  return { socket, sockets, statuses, events, last, handshake };
}

let storage: ReturnType<typeof watchStorage>;
beforeEach(() => {
  vi.useFakeTimers();
  storage = watchStorage();
});
afterEach(() => {
  storage.restore();
  vi.useRealTimers();
});

describe("an app's own gateway connection, which holds nothing but the app's credential", () => {
  it("answers the challenge with a connect whose auth is the app credential alone: no device, no signature, no token", () => {
    const h = harness();
    expect(h.sockets).toHaveLength(1);
    expect(h.last().url).toBe(URL);
    expect(h.last().sent).toEqual([]);
    h.last().receive({ type: "event", event: "connect.challenge", payload: { nonce: "n-1" } });
    const connect = h.last().sent[0] as ReturnType<typeof appConnectFrame>;
    expect(connect).toEqual(appConnectFrame(connect.id, CREDENTIAL));
    expect(connect.method).toBe("connect");
    expect(connect.params.auth).toEqual({ appCredential: CREDENTIAL });
    expect(Object.keys(connect.params).sort()).toEqual(["auth", "client", "maxProtocol", "minProtocol", "role"]);
    const wire = JSON.stringify(connect);
    for (const word of ["device", "signature", "deviceToken", "bootstrapToken", "token\"", "scopes", "nonce"]) {
      expect(wire, word).not.toContain(word);
    }
    expect(storage.touched).toEqual([]);
  });

  it("stamps each request with the project it is given, beside the method, and never the connect request", async () => {
    const h = harness();
    h.last().receive({ type: "event", event: "connect.challenge", payload: { nonce: "n-1" } });
    expect(Object.keys(h.last().sent[0] as object)).not.toContain("project");
    expect(JSON.stringify(h.last().sent[0])).not.toContain("proj-a");
    const connect = h.last().sent[0] as { id: string };
    h.last().receive({ type: "res", id: connect.id, ok: true, payload: { type: "hello-ok", policy: { tickIntervalMs: 30_000 } } });
    void h.socket.request("arc.tree", { sessionKey: "agent:main:main" }, "proj-a");
    void h.socket.request("health", {});
    const [stamped, bare] = h.last().sent.slice(-2) as Array<Record<string, unknown>>;
    expect(stamped).toMatchObject({ type: "req", method: "arc.tree", project: "proj-a", params: { sessionKey: "agent:main:main" } });
    expect(Object.keys(stamped).sort()).toEqual(["id", "method", "params", "project", "type"]);
    expect(Object.keys(bare)).not.toContain("project");
  });

  it("relays requests, answers and events once the hello arrives, and touches no storage doing it", async () => {
    const h = harness();
    h.handshake();
    expect(h.statuses.at(-1)).toEqual(["connected", { final: false }]);
    const answer = h.socket.request("arc.tree", { sessionKey: "agent:main:main" });
    const req = h.last().sent.at(-1) as { id: string; method: string; params: unknown };
    expect(req).toMatchObject({ type: "req", method: "arc.tree", params: { sessionKey: "agent:main:main" } });
    h.last().receive({ type: "res", id: req.id, ok: true, payload: { ok: true } });
    await expect(answer).resolves.toMatchObject({ ok: true, payload: { ok: true } });
    h.last().receive({ type: "event", event: "arc.changed", payload: { what: "session" }, seq: 4 });
    expect(h.events).toEqual([["arc.changed", { what: "session" }, 4]]);
    expect(storage.touched).toEqual([]);
  });

  it("ends for good, signing nobody out, when the runtime refuses the credential", () => {
    const h = harness();
    h.last().receive({ type: "event", event: "connect.challenge", payload: { nonce: "n-1" } });
    const connect = h.last().sent[0] as { id: string };
    h.last().receive({ type: "res", id: connect.id, ok: false, error: { code: "INVALID_REQUEST", message: "app credential expired" } });
    expect(h.statuses).toEqual([["disconnected", { final: true, reason: "app credential expired" }]]);
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(storage.touched).toEqual([]);
  });

  it("ends for good on a policy close (revoked, expired, app removed), even one worded as a device revoke", () => {
    const h = harness();
    h.handshake();
    h.last().drop(1008, "device token revoked");
    expect(h.statuses.at(-1)).toEqual(["disconnected", { final: true, reason: "device token revoked" }]);
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(storage.touched).toEqual([]);
  });

  it("reconnects a dropped connection with the same credential, and never sends on the dead one", async () => {
    const h = harness();
    h.handshake();
    const waiting = h.socket.request("arc.tree", {});
    h.last().drop(1006);
    await expect(waiting).rejects.toMatchObject({ reason: "connection_lost" });
    expect(h.statuses.at(-1)).toEqual(["connecting", { final: false }]);
    await expect(h.socket.request("arc.tree", {})).rejects.toMatchObject({ reason: "not_connected" });
    vi.advanceTimersByTime(1_000);
    expect(h.sockets).toHaveLength(2);
    h.handshake();
    expect((h.last().sent[0] as ReturnType<typeof appConnectFrame>).params.auth).toEqual({ appCredential: CREDENTIAL });
    expect(h.statuses.at(-1)).toEqual(["connected", { final: false }]);
  });

  it("gives up on a first connect that never came up rather than retrying", () => {
    const h = harness();
    h.last().drop(1006, "unreachable");
    expect(h.statuses).toEqual([["disconnected", { final: true, reason: "unreachable" }]]);
  });

  it("treats a socket that missed two ticks as dead, and one that ticks as alive", () => {
    const h = harness();
    h.handshake(1_000);
    vi.advanceTimersByTime(1_500);
    h.last().receive({ type: "event", event: "tick", payload: {} });
    vi.advanceTimersByTime(1_500);
    expect(h.sockets).toHaveLength(1);
    vi.advanceTimersByTime(600);
    expect(h.statuses.at(-1)).toEqual(["connecting", { final: false }]);
  });

  it("closes when told, rejecting what waits, and opens nothing after", async () => {
    const h = harness();
    h.handshake();
    const waiting = h.socket.request("arc.tree", {});
    h.socket.close();
    await expect(waiting).rejects.toMatchObject({ reason: "connection_lost" });
    expect(h.statuses.at(-1)).toEqual(["disconnected", { final: true, reason: "closed" }]);
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(1);
  });
});

describe("the app connection's code", () => {
  // Raw sources, read the way known-ui-routes reads the runtime's: the modules an app's connection is made of.
  const sources = import.meta.glob<string>(["./app-socket.ts", "./app-relay.ts", "./app-session.ts", "./app-connection-host.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  });

  it("names no stored credential and imports nothing that reads or clears one", () => {
    expect(Object.keys(sources)).toHaveLength(4);
    for (const [file, text] of Object.entries(sources)) {
      for (const word of ["localStorage", "sessionStorage", "oc:gateway", "agency-device-identity-v1", "player-one-device-auth", "device-identity", "gateway/settings", "gateway/client\"", "forceLogin", "clearDeviceToken"]) {
        expect(text, `${file} names ${word}`).not.toContain(word);
      }
    }
  });
});

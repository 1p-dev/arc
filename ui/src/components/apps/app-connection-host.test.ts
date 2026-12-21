import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";
import type { ResponseFrame } from "@/gateway/types";
import { createAppConnectionHost } from "./app-connection-host";
import type { AppContext, AppPortMessage, AppStatus } from "./app-frame-protocol";
import type { PortLike } from "./app-relay";
import type { AppSocket, AppSocketOptions } from "./app-socket";
import { APPS_SESSION_RENEW, AppSessionError, type AppSession } from "./app-session";

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;
const CREDENTIAL = "appcred_" + "c".repeat(32);
const SESSION: AppSession = {
  credential: CREDENTIAL,
  instanceId: "d".repeat(32),
  src: `/__files__/app_${"d".repeat(32)}/`,
  expiresAt: T0 + 15 * MINUTE,
};

const CONTEXT: AppContext = {
  projectId: "proj-a",
  allProjects: false,
  projectName: null,
  agentId: "main",
  sessionKey: "agent:main:main",
  person: { id: "contact-1", name: "Frank" },
  theme: "light",
  locale: "en-GB",
};

function fakeSocket() {
  let options: AppSocketOptions | null = null;
  const socket = {
    status: "connecting" as AppStatus,
    request: vi.fn(async (_method?: string, _params?: Record<string, unknown>, _project?: string): Promise<ResponseFrame> => ({ type: "res", id: "x", ok: true, payload: { ok: true } })),
    close: vi.fn(() => options?.onStatus("disconnected", { final: true, reason: "closed" })),
  };
  return {
    socket,
    open: (given: AppSocketOptions): AppSocket => {
      options = given;
      return socket;
    },
    options: () => options as AppSocketOptions,
  };
}

function fakePort() {
  const sent: AppPortMessage[] = [];
  const port: PortLike & { sent: AppPortMessage[]; closed: boolean; deliver: (data: unknown) => void } = {
    sent,
    closed: false,
    onmessage: null,
    postMessage: (message) => sent.push(message),
    close() {
      port.closed = true;
    },
    deliver(data) {
      port.onmessage?.({ data } as MessageEvent);
    },
  };
  return port;
}

function setup(uiAnswer: () => Promise<ResponseFrame> = async () => ({ type: "res", id: "r", ok: true, payload: { expiresAt: Date.now() + 15 * MINUTE } })) {
  const fake = fakeSocket();
  const uiRequest = vi.fn(uiAnswer);
  const onEnded = vi.fn();
  const host = createAppConnectionHost({ session: SESSION, socketUrl: "wss://arc.example.com/ws", uiRequest, onEnded, openSocket: fake.open, context: CONTEXT });
  return { ...fake, uiRequest, onEnded, host };
}

/** Lets a renewal's answer arrive: it is a promise chain, not a timer. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("the host that holds an open app's connection", () => {
  it("opens the app's own connection with the app's credential on the page's gateway address", () => {
    const h = setup();
    expect(h.options()).toMatchObject({ url: "wss://arc.example.com/ws", credential: CREDENTIAL });
  });

  it("relays the frame's requests on the app's connection only: the page's own connection sees none of them", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    expect(port.sent.filter((m) => m.t === "status")).toEqual([{ t: "status", status: "connecting" }]);
    port.deliver({ t: "req", id: "1", method: "arc.waiting", params: { sessionKey: "agent:main:main" } });
    port.deliver({ t: "req", id: "2", method: "connect", params: {} });
    port.deliver({ t: "req", id: "3", method: "apps.session.mint", params: { source: "arc", name: "arc-live" } });
    port.deliver({ t: "req", id: "4", method: "apps.session.renew", params: { credential: CREDENTIAL } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request).toHaveBeenCalledTimes(1);
    expect(h.socket.request).toHaveBeenCalledWith("arc.waiting", { sessionKey: "agent:main:main" }, "proj-a");
    expect(h.uiRequest).not.toHaveBeenCalled();
    expect(port.sent.filter((m) => m.t === "res").map((m) => [m.t === "res" && m.id, m.t === "res" && m.ok])).toEqual([
      ["2", false],
      ["3", false],
      ["4", false],
      ["1", true],
    ]);
    expect(JSON.stringify(port.sent)).not.toContain(CREDENTIAL);
  });

  it("passes the connection's status and events to the frame", () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.options().onStatus("connected", { final: false });
    h.options().onEvent("arc.changed", { what: "journal" }, 9);
    expect(port.sent.slice(3)).toEqual([
      { t: "status", status: "connected" },
      { t: "evt", event: "arc.changed", payload: { what: "journal" }, seq: 9 },
    ]);
  });

  it("takes one port per frame: a second is closed unanswered", () => {
    const h = setup();
    const first = fakePort();
    const second = fakePort();
    h.host.attachPort(first);
    h.host.attachPort(second);
    expect(second.closed).toBe(true);
    expect(second.sent).toEqual([]);
    expect(first.closed).toBe(false);
  });

  it("renews the credential at two-thirds of its lifetime on the page's own connection, and again after", async () => {
    const h = setup();
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(h.uiRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.uiRequest).toHaveBeenCalledTimes(1);
    expect(h.uiRequest).toHaveBeenCalledWith(APPS_SESSION_RENEW, { credential: CREDENTIAL });
    await settle();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.uiRequest).toHaveBeenCalledTimes(2);
    expect(h.onEnded).not.toHaveBeenCalled();
  });

  it("ends the app and closes its connection and port when a renewal is refused", async () => {
    const h = setup(async () => ({ type: "res", id: "r", ok: true, payload: { ok: false, code: "unknown", message: "That session has ended." } }));
    const port = fakePort();
    h.host.attachPort(port);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await settle();
    expect(h.onEnded).toHaveBeenCalledWith("That session has ended.");
    expect(h.socket.close).toHaveBeenCalled();
    expect(port.closed).toBe(true);
    expect(port.sent.at(-1)).toEqual({ t: "status", status: "disconnected" });
  });

  it("asks again when the page's own connection gave no answer, while the credential still has time", async () => {
    let calls = 0;
    const h = setup(async () => {
      calls += 1;
      if (calls === 1) throw new GatewayRequestError("Not connected", "not_connected");
      return { type: "res", id: "r", ok: true, payload: { expiresAt: Date.now() + 15 * MINUTE } };
    });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.uiRequest).toHaveBeenCalledTimes(1);
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.uiRequest).toHaveBeenCalledTimes(2);
    expect(h.onEnded).not.toHaveBeenCalled();
  });

  it("ends the app when its connection ends for good", () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.options().onStatus("disconnected", { final: true, reason: "app credential revoked" });
    expect(h.onEnded).toHaveBeenCalledWith("app credential revoked");
    expect(port.closed).toBe(true);
  });

  it("closes with the frame: the connection, the port and the renewal all stop", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.host.dispose();
    expect(h.socket.close).toHaveBeenCalledTimes(1);
    expect(port.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.uiRequest).not.toHaveBeenCalled();
    expect(h.onEnded).not.toHaveBeenCalled();
    const late = fakePort();
    h.host.attachPort(late);
    expect(late.closed).toBe(true);
  });
});

describe("Arc's look, as the host tells the frame", () => {
  function themed(theme: "light" | "dark" = "light", relay?: Parameters<typeof createAppConnectionHost>[0]["relay"]) {
    const fake = fakeSocket();
    const host = createAppConnectionHost({
      session: SESSION,
      socketUrl: "wss://arc.example.com/ws",
      uiRequest: vi.fn(async (): Promise<ResponseFrame> => ({ type: "res", id: "r", ok: true, payload: {} })),
      onEnded: vi.fn(),
      openSocket: fake.open,
      context: { ...CONTEXT, theme },
      relay,
    });
    return { ...fake, host };
  }
  const themes = (port: ReturnType<typeof fakePort>) => port.sent.filter((m) => m.t === "theme");

  it("tells the frame the theme when its port attaches, before the context and the status", () => {
    const h = themed("dark");
    const port = fakePort();
    h.host.attachPort(port);
    expect(port.sent).toEqual([
      { t: "theme", mode: "dark" },
      { t: "context", context: { ...CONTEXT, theme: "dark" } },
      { t: "status", status: "connecting" },
    ]);
  });

  it("tells the frame each change, and never the same mode twice in a row", () => {
    const h = themed("light");
    const port = fakePort();
    h.host.attachPort(port);
    h.host.setTheme("light");
    h.host.setTheme("dark");
    h.host.setTheme("dark");
    h.host.setTheme("light");
    expect(themes(port)).toEqual([
      { t: "theme", mode: "light" },
      { t: "theme", mode: "dark" },
      { t: "theme", mode: "light" },
    ]);
  });

  it("keeps a change made before the port attaches, and tells it on attach", () => {
    const h = themed("light");
    h.host.setTheme("dark");
    const port = fakePort();
    h.host.attachPort(port);
    expect(port.sent).toEqual([
      { t: "theme", mode: "dark" },
      { t: "context", context: { ...CONTEXT, theme: "dark" } },
      { t: "status", status: "connecting" },
    ]);
  });

  it("tells a closed frame nothing", () => {
    const h = themed("light");
    const port = fakePort();
    h.host.attachPort(port);
    h.host.dispose();
    const before = port.sent.length;
    h.host.setTheme("dark");
    expect(port.sent).toHaveLength(before);
  });

  it("hands the page's own kinds from the port to the page's handlers", async () => {
    const onOpen = vi.fn();
    const onView = vi.fn();
    const onCount = vi.fn();
    const onPopout = vi.fn();
    const h = themed("light", { onOpen, onView, onCount, onPopout });
    const port = fakePort();
    h.host.attachPort(port);
    port.deliver({ t: "open", kind: "agent", ref: "arc-coder" });
    port.deliver({ t: "view", query: "tab=organization" });
    port.deliver({ t: "count", view: "tasks", n: 5 });
    port.deliver({ t: "popout" });
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpen.mock.calls).toEqual([[{ kind: "agent", ref: "arc-coder" }]]);
    expect(onView.mock.calls).toEqual([["tab=organization"]]);
    expect(onCount.mock.calls).toEqual([["tasks", 5]]);
    expect(onPopout).toHaveBeenCalledTimes(1);
    expect(h.socket.request).not.toHaveBeenCalled();
  });

  it("pushes show messages to the frame and queues one called before port attach", () => {
    const h = themed("light");
    h.host.showView("tasks");
    const port = fakePort();
    h.host.attachPort(port);
    expect(port.sent.at(-1)).toEqual({ t: "show", view: "tasks" });
    h.host.showView("decisions");
    expect(port.sent.at(-1)).toEqual({ t: "show", view: "decisions" });
    h.host.dispose();
    const before = port.sent.length;
    h.host.showView("activity");
    expect(port.sent).toHaveLength(before);
  });
});

describe("the page context the host gives an app (Frank, 24 Nov 2026)", () => {
  const sentContexts = (port: ReturnType<typeof fakePort>) => port.sent.filter((m) => m.t === "context");
  const gatewayContextCalls = (h: ReturnType<typeof setup>) => h.socket.request.mock.calls.filter(([method]) => method === "apps.session.context");

  it("gives the frame the whole snapshot when its port attaches", () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    expect(sentContexts(port)).toEqual([{ t: "context", context: CONTEXT }]);
  });

  it("stamps every request with the host's project, from the first", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    port.deliver({ t: "req", id: "1", method: "arc.tree", params: { sessionKey: "agent:main:main" } });
    port.deliver({ t: "req", id: "2", method: "journal.query", params: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request.mock.calls).toEqual([
      ["arc.tree", { sessionKey: "agent:main:main" }, "proj-a"],
      ["journal.query", {}, "proj-a"],
    ]);
  });

  it("tells the gateway the project when the connection comes up, and again each time it reconnects", () => {
    const h = setup();
    h.host.attachPort(fakePort());
    expect(gatewayContextCalls(h)).toEqual([]);
    h.socket.status = "connected";
    h.options().onStatus("connected", { final: false });
    h.options().onStatus("connecting", { final: false });
    h.options().onStatus("connected", { final: false });
    expect(gatewayContextCalls(h)).toEqual([
      ["apps.session.context", {}, "proj-a"],
      ["apps.session.context", {}, "proj-a"],
    ]);
  });

  it("on a project switch tells the gateway first, then the frame, and the next request carries the new project", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.socket.status = "connected";
    h.host.setContext({ ...CONTEXT, projectId: "proj-b" });
    expect(h.socket.request.mock.calls).toEqual([["apps.session.context", {}, "proj-b"]]);
    expect(sentContexts(port).at(-1)).toEqual({ t: "context", context: { ...CONTEXT, projectId: "proj-b" } });
    port.deliver({ t: "req", id: "9", method: "arc.tree", params: { sessionKey: "agent:main:main" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request.mock.calls.at(-1)).toEqual(["arc.tree", { sessionKey: "agent:main:main" }, "proj-b"]);
  });

  it("tells the frame a change of agent or chat without telling the gateway a project that did not change", () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.socket.status = "connected";
    h.host.setContext({ ...CONTEXT, sessionKey: "agent:main:other", agentId: "main" });
    h.host.setContext({ ...CONTEXT, sessionKey: "agent:main:other", agentId: "main" });
    expect(sentContexts(port)).toHaveLength(2);
    expect(gatewayContextCalls(h)).toEqual([]);
  });

  it("keeps a switch made before the port attaches: the first context is the new one, and the stamp too", async () => {
    const h = setup();
    h.host.setContext({ ...CONTEXT, projectId: "proj-c" });
    const port = fakePort();
    h.host.attachPort(port);
    expect(sentContexts(port)).toEqual([{ t: "context", context: { ...CONTEXT, projectId: "proj-c" } }]);
    port.deliver({ t: "req", id: "1", method: "arc.tree", params: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request.mock.calls.at(-1)).toEqual(["arc.tree", {}, "proj-c"]);
  });

  it("never lets the app set the project: a project on its message, or in its params, changes nothing", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    port.deliver({ t: "req", id: "1", method: "arc.tree", params: { sessionKey: "agent:main:main" }, project: "proj-evil" });
    port.deliver({ t: "req", id: "2", method: "journal.query", params: { project: "proj-evil", projectId: "proj-evil" } });
    port.deliver({ t: "context", context: { ...CONTEXT, projectId: "proj-evil" } });
    port.deliver({ t: "req", id: "3", method: "arc.tree", params: {}, context: { projectId: "proj-evil" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request.mock.calls).toEqual([
      ["arc.tree", { sessionKey: "agent:main:main" }, "proj-a"],
      // A handler's own parameter is the app's word, passed on unchanged; the gateway's fence refuses another project there.
      ["journal.query", { project: "proj-evil", projectId: "proj-evil" }, "proj-a"],
      ["arc.tree", {}, "proj-a"],
    ]);
    expect(sentContexts(port)).toEqual([{ t: "context", context: CONTEXT }]);
  });

  it("refuses the app the gateway's context method, however it is spelt: only the host tells the gateway", async () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    for (const method of ["apps.session.context", "Apps.Session.Context", " apps.session.context"]) {
      port.deliver({ t: "req", id: method, method, params: { projectId: "proj-evil" } });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(h.socket.request).not.toHaveBeenCalled();
    expect(port.sent.filter((m) => m.t === "res").every((m) => m.t === "res" && !m.ok)).toBe(true);
  });

  it("tells a closed frame nothing and the gateway nothing", () => {
    const h = setup();
    const port = fakePort();
    h.host.attachPort(port);
    h.host.dispose();
    h.socket.request.mockClear();
    const before = port.sent.length;
    h.host.setContext({ ...CONTEXT, projectId: "proj-b" });
    expect(port.sent).toHaveLength(before);
    expect(h.socket.request).not.toHaveBeenCalled();
  });
});

// Frank, 26 Nov 2026 09:31: nothing may take a box from the person typing in it, and a gateway restart (the roll at
// 09:31) ended the app's session, so the page replaced the frame, and what was typed in it, with a notice.
describe("an app's session that the gateway forgot (a restart): minted again under the same frame", () => {
  const SECOND: AppSession = { credential: "appcred_" + "e".repeat(32), instanceId: "f".repeat(32), src: `/__files__/app_${"f".repeat(32)}/`, expiresAt: T0 + 30 * MINUTE }; // A stand-in, not a secret: secret-scan-ok

  /** A new fake connection for each one the host opens, with the credential it was opened with. */
  function fakeSockets() {
    const opened: Array<{ credential: string; options: AppSocketOptions; socket: ReturnType<typeof fakeSocket>["socket"] }> = [];
    return {
      opened,
      open: (given: AppSocketOptions): AppSocket => {
        const fake = fakeSocket();
        const socket = fake.open(given);
        const { credential } = given;
        opened.push({ credential, options: given, socket: fake.socket });
        return socket;
      },
      last: () => opened[opened.length - 1],
    };
  }

  function setupRemint(remint: () => Promise<AppSession>, uiAnswer?: () => Promise<ResponseFrame>) {
    const sockets = fakeSockets();
    const uiRequest = vi.fn(uiAnswer ?? (async (): Promise<ResponseFrame> => ({ type: "res", id: "r", ok: true, payload: { expiresAt: Date.now() + 15 * MINUTE } })));
    const onEnded = vi.fn();
    const onReconnecting = vi.fn();
    const mint = vi.fn(remint);
    const host = createAppConnectionHost({ session: SESSION, socketUrl: "wss://arc.example.com/ws", uiRequest, onEnded, onReconnecting, remint: mint, openSocket: sockets.open, context: CONTEXT });
    const port = fakePort();
    host.attachPort(port);
    sockets.last().options.onStatus("connected", { final: false });
    return { sockets, uiRequest, onEnded, onReconnecting, mint, host, port };
  }

  it("opens a new connection with a new session, under the same port, and never ends the app", async () => {
    const h = setupRemint(async () => SECOND);
    h.sockets.last().options.onStatus("disconnected", { final: true, reason: "unknown app session" });
    vi.advanceTimersByTime(0);
    await settle();
    expect(h.mint).toHaveBeenCalledTimes(1);
    expect(h.sockets.opened.map((o) => o.credential)).toEqual([CREDENTIAL, SECOND.credential]);
    expect(h.sockets.opened[0].socket.close).toHaveBeenCalled();
    h.sockets.last().options.onStatus("connected", { final: false });
    // The frame heard its connection go and come back, on the same port, and the app goes on.
    expect([h.port.closed, h.onEnded.mock.calls.length]).toEqual([false, 0]);
    expect(h.port.sent.filter((m) => m.t === "status").map((m) => (m as { status: string }).status)).toEqual(["connecting", "connected", "disconnected", "connected"]);
    // The new connection is told the project, and the frame's requests go on it.
    expect(h.sockets.last().socket.request).toHaveBeenCalledWith("apps.session.context", {}, "proj-a");
    h.port.deliver({ t: "req", id: "q1", method: "arc.tree", params: {} });
    await settle();
    expect(h.sockets.last().socket.request).toHaveBeenCalledWith("arc.tree", {}, "proj-a");
    expect(h.sockets.opened[0].socket.request).not.toHaveBeenCalledWith("arc.tree", expect.anything(), expect.anything());
    // The old connection's last words are not the frame's.
    h.sockets.opened[0].options.onStatus("disconnected", { final: true, reason: "closed" });
    expect([h.mint.mock.calls.length, h.onEnded.mock.calls.length]).toEqual([1, 0]);
  });

  it("keeps trying while the gateway is down: three quick tries, then “Reconnecting…” and one a minute, until it is back", async () => {
    let failures = 5;
    const h = setupRemint(async () => {
      if (failures > 0) {
        failures -= 1;
        throw new GatewayRequestError("Not connected", "not_connected");
      }
      return SECOND;
    });
    h.sockets.last().options.onStatus("disconnected", { final: true, reason: "Connection lost" });
    const tryAt = async (ms: number) => {
      vi.advanceTimersByTime(ms);
      await settle();
    };
    await tryAt(0);
    await tryAt(5_000);
    expect([h.mint.mock.calls.length, h.onReconnecting.mock.calls]).toEqual([2, []]);
    await tryAt(15_000);
    // The quick tries are spent: the page says so over the frame, and the next try is a minute away.
    expect([h.mint.mock.calls.length, h.onReconnecting.mock.calls]).toEqual([3, [[true]]]);
    await tryAt(59_000);
    expect(h.mint).toHaveBeenCalledTimes(3);
    await tryAt(1_000);
    await tryAt(60_000);
    expect(h.mint).toHaveBeenCalledTimes(5);
    await tryAt(60_000);
    // Back after about four minutes: a new connection, the notice gone, and never an end.
    expect(h.mint).toHaveBeenCalledTimes(6);
    h.sockets.last().options.onStatus("connected", { final: false });
    expect([h.sockets.last().credential, h.onReconnecting.mock.calls, h.onEnded.mock.calls.length, h.port.closed]).toEqual([SECOND.credential, [[true], [false]], 0, false]);
  });

  // The Arc lead, 26 Nov 2026, after #385's live check: back online, the app waited 29 s more for its next try.
  it("tries at once when the page's own connection is back, not at its next once-a-minute try", async () => {
    let failures = 3;
    const h = setupRemint(async () => {
      if (failures > 0) {
        failures -= 1;
        throw new GatewayRequestError("Not connected", "not_connected");
      }
      return SECOND;
    });
    h.sockets.last().options.onStatus("disconnected", { final: true, reason: "Connection lost" });
    for (const ms of [0, 5_000, 15_000, 10_000]) {
      vi.advanceTimersByTime(ms);
      await settle();
    }
    // The quick tries are spent and the next is a minute away; the page's own connection comes back meanwhile.
    expect([h.mint.mock.calls.length, h.onReconnecting.mock.calls]).toEqual([3, [[true]]]);
    h.host.retryNow();
    await settle();
    expect([h.mint.mock.calls.length, h.sockets.last().credential]).toEqual([4, SECOND.credential]);
    h.sockets.last().options.onStatus("connected", { final: false });
    expect(h.onReconnecting.mock.calls).toEqual([[true], [false]]);
    // The try that was waiting is gone, and with nothing waiting, nothing more is minted.
    h.host.retryNow();
    vi.advanceTimersByTime(2 * MINUTE);
    await settle();
    expect([h.mint.mock.calls.length, h.onEnded.mock.calls.length]).toEqual([4, 0]);
  });

  it("ends the app only when the runtime refuses the new session", async () => {
    const h = setupRemint(async () => {
      throw new AppSessionError("There is no app with that name.", "not_found");
    });
    h.sockets.last().options.onStatus("disconnected", { final: true, reason: "unknown app session" });
    vi.advanceTimersByTime(0);
    await settle();
    expect(h.onEnded.mock.calls).toEqual([["There is no app with that name."]]);
    expect(h.port.closed).toBe(true);
    vi.advanceTimersByTime(10 * MINUTE);
    await settle();
    expect(h.mint).toHaveBeenCalledTimes(1);
  });

  it("takes a gateway still starting for no gateway yet, and tries again", async () => {
    let starting = true;
    const h = setupRemint(async () => {
      if (starting) {
        starting = false;
        throw new AppSessionError("The gateway is starting.", "UNAVAILABLE");
      }
      return SECOND;
    });
    h.sockets.last().options.onStatus("disconnected", { final: true, reason: "unknown app session" });
    vi.advanceTimersByTime(0);
    await settle();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect([h.mint.mock.calls.length, h.onEnded.mock.calls.length, h.sockets.last().credential]).toEqual([2, 0, SECOND.credential]);
  });

  it("mints again when a renewal is refused, rather than ending the app", async () => {
    const h = setupRemint(
      async () => SECOND,
      async () => ({ type: "res", id: "r", ok: false, error: { code: "INVALID_REQUEST", message: "unknown app credential" } }),
    );
    vi.advanceTimersByTime(10 * MINUTE);
    await settle();
    vi.advanceTimersByTime(0);
    await settle();
    expect([h.mint.mock.calls.length, h.onEnded.mock.calls.length, h.sockets.last().credential]).toEqual([1, 0, SECOND.credential]);
    expect(h.sockets.opened[0].socket.close).toHaveBeenCalled();
  });
});

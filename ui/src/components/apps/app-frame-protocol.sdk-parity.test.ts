import { describe, expect, it, vi } from "vitest";
import { APP_CONNECTED, APP_INSTANCE_META, APP_PORT_KINDS, APP_READY, APP_STATUSES, APP_THEME_MODES } from "./app-frame-protocol";

/**
 * The frame SDK (`runtime/assets/apps/sdk.js`) and this page speak one protocol and cannot import each other, so the
 * SDK is run here, in a window of its own, against the page's names: what it posts and what it answers to.
 */

const SDK = Object.values(
  import.meta.glob<string>("../../../../runtime/assets/apps/sdk.js", { query: "?raw", import: "default", eager: true }),
);

const ID = "9".repeat(32);

type Listener = (event: unknown) => void;

function runSdk(options: { framed?: boolean; meta?: string | null; prefersDark?: boolean } = {}) {
  const parent = { postMessage: vi.fn() };
  const listeners = new Set<Listener>();
  const win: Record<string, unknown> = {
    addEventListener: (type: string, fn: Listener) => type === "message" && listeners.add(fn),
    removeEventListener: (type: string, fn: Listener) => type === "message" && listeners.delete(fn),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  };
  if (options.prefersDark !== undefined) {
    win.matchMedia = (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && options.prefersDark === true });
  }
  win.parent = options.framed === false ? win : parent;
  const meta = options.meta === undefined ? ID : options.meta;
  /** Every `data-theme` the SDK writes on `<html>`, in order. */
  const themes: string[] = [];
  const doc = {
    documentElement: {
      setAttribute: (name: string, value: string) => {
        if (name === "data-theme") themes.push(value);
      },
    },
    querySelector: (selector: string) =>
      selector === `meta[name="${APP_INSTANCE_META}"]` && meta !== null ? { getAttribute: () => meta } : null,
  };
  new Function("window", "document", SDK[0])(win, doc);
  const port = { postMessage: vi.fn(), onmessage: null as null | ((event: { data: unknown }) => void) };
  const message = (event: unknown) => [...listeners].forEach((fn) => fn(event));
  const playerOne = win.PlayerOne as { connect: () => Promise<Gateway>; instanceId: string };
  return { parent, port, message, playerOne, listeners, themes };
}

/** An SDK that has been handed its port, and its gateway. */
async function connected(options: Parameters<typeof runSdk>[0] = {}) {
  const sdk = runSdk(options);
  sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
  const gw = await sdk.playerOne.connect();
  return { sdk, gw };
}

type Gateway = {
  request: (method: string, params?: unknown) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>;
  on: (event: string, fn: (payload: unknown) => void) => () => void;
  onStatus: (fn: (status: string) => void) => () => void;
  openChat: (sessionKey: unknown) => void;
  open: (kind: unknown, ref: unknown, options?: unknown) => void;
  setView: (query: unknown) => void;
  popout: () => void;
  onTheme: (fn: (mode: string) => void) => () => void;
  theme: string | null;
  status: string;
};

describe("the frame SDK speaks the page's frame protocol", () => {
  it("is found", () => {
    expect(SDK).toHaveLength(1);
  });

  it("reads its instance from the page's meta and posts one ready, to any origin, when it loads", () => {
    const sdk = runSdk();
    expect(sdk.playerOne.instanceId).toBe(ID);
    expect(sdk.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(sdk.parent.postMessage).toHaveBeenCalledWith({ type: APP_READY, instanceId: ID }, "*");
  });

  it("takes its port only from its parent, for its own instance, once", async () => {
    const sdk = runSdk();
    const connected = sdk.playerOne.connect();
    sdk.message({ source: { other: true }, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: "1".repeat(32) }, ports: [sdk.port] });
    sdk.message({ source: sdk.parent, data: { type: APP_READY, instanceId: ID }, ports: [sdk.port] });
    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [] });
    expect(sdk.port.onmessage).toBeNull();
    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
    const gw = await connected;
    expect(sdk.port.onmessage).toBeTypeOf("function");
    expect(sdk.listeners.size).toBe(0);
    await expect(sdk.playerOne.connect()).resolves.toBe(gw);
  });

  it("sends requests and reads answers, events and statuses in the page's port kinds", async () => {
    const sdk = runSdk();
    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
    const gw = await sdk.playerOne.connect();
    const answer = gw.request("arc.tree", { sessionKey: "agent:main:main" });
    const req = sdk.port.postMessage.mock.calls[0][0] as { t: string; id: string; method: string; params: unknown };
    expect(req).toEqual({ t: APP_PORT_KINDS.req, id: req.id, method: "arc.tree", params: { sessionKey: "agent:main:main" } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.res, id: req.id, ok: true, payload: { ok: true } } });
    await expect(answer).resolves.toEqual({ ok: true, payload: { ok: true }, error: undefined });

    const seen: unknown[] = [];
    const off = gw.on("arc.changed", (payload) => seen.push(payload));
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.evt, event: "arc.changed", payload: { what: "session" }, seq: 2 } });
    off();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.evt, event: "arc.changed", payload: { what: "division" } } });
    expect(seen).toEqual([{ what: "session" }]);

    const statuses: string[] = [];
    gw.onStatus((status) => statuses.push(status));
    for (const status of APP_STATUSES) sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.status, status } });
    expect(statuses).toEqual([...APP_STATUSES]);
    expect(gw.status).toBe(APP_STATUSES[APP_STATUSES.length - 1]);
  });

  it("does not ask for a port when it is not framed or the page names no instance, and says so to connect", async () => {
    for (const sdk of [runSdk({ framed: false }), runSdk({ meta: null })]) {
      expect(sdk.parent.postMessage).not.toHaveBeenCalled();
      await expect(sdk.playerOne.connect()).rejects.toThrow(/not open as an app/);
    }
  });

  it("asks the page to open a chat in the page's own kind, and asks nothing for what is not a key", async () => {
    const { sdk, gw } = await connected();
    gw.openChat("agent:main:main");
    gw.openChat("");
    gw.openChat(42);
    gw.openChat(null);
    expect(sdk.port.postMessage.mock.calls).toEqual([[{ t: APP_PORT_KINDS.open, kind: "chat", ref: "agent:main:main" }]]);
  });

  it("asks the page to open a chat, session, agent or job, with a draft for what it is given one", async () => {
    const { sdk, gw } = await connected();
    gw.open("chat", "agent:main:main", { draft: "The second logo." });
    gw.open("session", "agent:main:main");
    gw.open("agent", "arc-coder");
    gw.open("job", "job_1", {});
    expect(sdk.port.postMessage.mock.calls).toEqual([
      [{ t: APP_PORT_KINDS.open, kind: "chat", ref: "agent:main:main", draft: "The second logo." }],
      [{ t: APP_PORT_KINDS.open, kind: "session", ref: "agent:main:main" }],
      [{ t: APP_PORT_KINDS.open, kind: "agent", ref: "arc-coder" }],
      [{ t: APP_PORT_KINDS.open, kind: "job", ref: "job_1" }],
    ]);
  });

  it("asks nothing for an unknown kind or an empty ref, and leaves out a draft that is not text", async () => {
    const { sdk, gw } = await connected();
    gw.open("page", "/admin");
    gw.open("Chat", "agent:main:main");
    gw.open("chat", "");
    gw.open("agent", 42);
    gw.open("chat", "agent:main:main", { draft: 42 });
    gw.open("chat", "agent:main:main", { draft: "" });
    expect(sdk.port.postMessage.mock.calls).toEqual([
      [{ t: APP_PORT_KINDS.open, kind: "chat", ref: "agent:main:main" }],
      [{ t: APP_PORT_KINDS.open, kind: "chat", ref: "agent:main:main" }],
    ]);
  });

  it("says the view in the page's own kind, a string only, and asks for a pop-out as exactly { t: popout }", async () => {
    const { sdk, gw } = await connected();
    gw.setView("chat=agent%3Amain%3Amain&tab=organization");
    gw.setView("");
    gw.setView(42);
    gw.setView({ tab: "organization" });
    gw.popout();
    expect(sdk.port.postMessage.mock.calls).toEqual([
      [{ t: APP_PORT_KINDS.view, query: "chat=agent%3Amain%3Amain&tab=organization" }],
      [{ t: APP_PORT_KINDS.view, query: "" }],
      [{ t: APP_PORT_KINDS.popout }],
    ]);
  });

  it("follows the browser's look on <html> until the page says Arc's", () => {
    expect(runSdk().themes).toEqual(["light"]);
    expect(runSdk({ prefersDark: false }).themes).toEqual(["light"]);
    expect(runSdk({ prefersDark: true }).themes).toEqual(["dark"]);
  });

  it("wears the theme the page sends, on <html> and to its listeners, and reads it back", async () => {
    const { sdk, gw } = await connected({ prefersDark: true });
    const heard: string[] = [];
    const off = gw.onTheme((mode) => heard.push(mode));
    expect(gw.theme).toBeNull();
    for (const mode of APP_THEME_MODES) sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.theme, mode } });
    expect(heard).toEqual([...APP_THEME_MODES]);
    expect(sdk.themes).toEqual(["dark", ...APP_THEME_MODES]);
    expect(gw.theme).toBe(APP_THEME_MODES[APP_THEME_MODES.length - 1]);
    off();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.theme, mode: "light" } });
    expect(heard).toEqual([...APP_THEME_MODES]);
  });

  it("ignores a theme that is not one of Arc's two", async () => {
    const { sdk, gw } = await connected();
    const heard: string[] = [];
    gw.onTheme((mode) => heard.push(mode));
    for (const mode of ["Dark", "system", "", "dark;background:url(x)", 1, null, undefined]) {
      sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.theme, mode } });
    }
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.theme } });
    expect(heard).toEqual([]);
    expect(sdk.themes).toEqual(["light"]);
    expect(gw.theme).toBeNull();
  });
});

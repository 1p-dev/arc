import { describe, expect, it, vi } from "vitest";
import { APP_FRAME_NAME_PREFIX, appFrameName } from "./AppFrame";
import { APP_CONNECTED, APP_INSTANCE_META, APP_PORT_KINDS, APP_READY, APP_STATUSES, APP_THEME_MODES, type AppContext } from "./app-frame-protocol";
import { APP_OPEN_KINDS } from "./app-open";

/**
 * The frame SDK (`runtime/assets/apps/sdk.js`) and this page speak one protocol and cannot import each other, so the
 * SDK is run here, in a window of its own, against the page's names: what it posts and what it answers to.
 */

const DTS = Object.values(
  import.meta.glob<string>("../../../../runtime/assets/apps/sdk.d.ts", { query: "?raw", import: "default", eager: true }),
);

const SDK = Object.values(
  import.meta.glob<string>("../../../../runtime/assets/apps/sdk.js", { query: "?raw", import: "default", eager: true }),
);

const ID = "9".repeat(32);

type Listener = (event: unknown) => void;

function runSdk(options: { framed?: boolean; meta?: string | null; prefersDark?: boolean; name?: unknown } = {}) {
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
  // The frame's name, as the page's `AppFrame` sets it (`appFrameName`).
  if (options.name !== undefined) win.name = options.name;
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
  const playerOne = win.PlayerOne as {
    connect: () => Promise<Gateway>;
    instanceId: string;
    context: () => AppContext | null;
    onContextChange: (fn: (context: AppContext) => void) => () => void;
    onShow: (fn: (view: string) => void) => () => void;
    setCount: (view: unknown, n: unknown) => void;
  };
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
  canOpen: (kind: unknown, ref: unknown) => Promise<boolean>;
  setView: (query: unknown) => void;
  popout: () => void;
  captureVoice: (options?: unknown) => Promise<unknown>;
  onNavigate: (fn: (target: { entryId: string }) => void) => () => void;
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

  it("asks the page to open an outside page as a link, its address as the ref, for the page to judge", async () => {
    const { sdk, gw } = await connected();
    gw.open("link", "https://example.com/a?b=1#c");
    expect(sdk.port.postMessage.mock.calls).toEqual([[{ t: APP_PORT_KINDS.open, kind: "link", ref: "https://example.com/a?b=1#c" }]]);
  });

  it("asks the page to start a new chat with a prompt and pinned skills, allowing an empty ref for the default agent", async () => {
    const { sdk, gw } = await connected();
    gw.open("new-chat", "", { prompt: "Help me start an arc.", skills: ["arc-router"] });
    gw.open("new-chat", "nova", { prompt: "Help me start an arc.", skills: ["arc-router", 42, ""] });
    expect(sdk.port.postMessage.mock.calls).toEqual([
      [{ t: APP_PORT_KINDS.open, kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] }],
      [{ t: APP_PORT_KINDS.open, kind: "new-chat", ref: "nova", prompt: "Help me start an arc.", skills: ["arc-router"] }],
    ]);
  });

  it("sends every kind the page reads", async () => {
    const { sdk, gw } = await connected();
    for (const kind of APP_OPEN_KINDS) gw.open(kind, "x");
    expect(sdk.port.postMessage.mock.calls.map(([message]) => (message as { kind: string }).kind)).toEqual([...APP_OPEN_KINDS]);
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

  it("follows the browser's look on <html> until the page says Arc's, when the frame is not named", () => {
    expect(runSdk().themes).toEqual(["light"]);
    expect(runSdk({ prefersDark: false }).themes).toEqual(["light"]);
    expect(runSdk({ prefersDark: true }).themes).toEqual(["dark"]);
  });

  it("wears the theme the page named the frame with before anything else, whatever the device says", () => {
    // Frank, 25 Nov 2026, 18:56: a phone whose system is dark and whose Arc is light. No first paint in the wrong one.
    expect(runSdk({ prefersDark: true, name: appFrameName("light") }).themes).toEqual(["light"]);
    expect(runSdk({ prefersDark: false, name: appFrameName("dark") }).themes).toEqual(["dark"]);
    expect(appFrameName("dark")).toBe(`${APP_FRAME_NAME_PREFIX}dark`);
  });

  it("takes only an exact light or dark from the frame's name, and otherwise starts from the device's", () => {
    for (const name of [
      "",
      "dark",
      `${APP_FRAME_NAME_PREFIX}Dark`,
      `${APP_FRAME_NAME_PREFIX}system`,
      `${APP_FRAME_NAME_PREFIX}dark `,
      ` ${APP_FRAME_NAME_PREFIX}dark`,
      `${APP_FRAME_NAME_PREFIX}dark\n`,
      `${APP_FRAME_NAME_PREFIX}dark;x`,
      `x${APP_FRAME_NAME_PREFIX}dark`,
      42,
      null,
    ]) {
      expect([name, runSdk({ prefersDark: false, name }).themes]).toEqual([name, ["light"]]);
    }
    // And the page names nothing it does not know: System before it resolves, or no theme at all.
    expect([appFrameName(undefined), appFrameName("system"), appFrameName("Dark"), appFrameName("")]).toEqual([undefined, undefined, undefined, undefined]);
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

const CONTEXT: AppContext = {
  projectId: "proj-a",
  allProjects: false,
  projectName: "Home",
  agentId: "main",
  sessionKey: "agent:main:main",
  person: { id: "contact-1", name: "Frank" },
  theme: "dark",
  locale: "en-GB",
};

describe("the frame SDK's page context", () => {
  it("is null until the page sends one, and reads the whole snapshot after", async () => {
    const { sdk } = await connected();
    expect(sdk.playerOne.context()).toBeNull();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: CONTEXT } });
    expect(sdk.playerOne.context()).toEqual(CONTEXT);
  });

  it("is there before connect resolves for an app that asks first, and tells a subscriber each change but not at subscribe", async () => {
    const sdk = runSdk();
    const heard: AppContext[] = [];
    sdk.playerOne.onContextChange((context) => heard.push(context));
    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
    expect(heard).toEqual([]);
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: CONTEXT } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: { ...CONTEXT, projectId: "proj-b" } } });
    expect(heard.map((c) => c.projectId)).toEqual(["proj-a", "proj-b"]);
    expect(sdk.playerOne.context()?.projectId).toBe("proj-b");
  });

  it("returns an unsubscribe, and ignores a listener that is not a function", async () => {
    const { sdk } = await connected();
    const heard: string[] = [];
    const off = sdk.playerOne.onContextChange((context) => heard.push(context.projectId));
    expect(sdk.playerOne.onContextChange(42 as never)).toBeTypeOf("function");
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: CONTEXT } });
    off();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: { ...CONTEXT, projectId: "proj-b" } } });
    expect(heard).toEqual(["proj-a"]);
  });

  it("hands out copies: an app that changes what it was given changes nothing for the next reader", async () => {
    const { sdk } = await connected();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: CONTEXT } });
    const first = sdk.playerOne.context() as AppContext;
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => {
      (first as { projectId: string }).projectId = "proj-evil";
    }).toThrow();
    expect(sdk.playerOne.context()?.projectId).toBe("proj-a");
  });

  it("ignores a context that is not a snapshot", async () => {
    const { sdk } = await connected();
    const heard: unknown[] = [];
    sdk.playerOne.onContextChange((context) => heard.push(context));
    for (const context of [null, undefined, 1, "proj-a", [], {}, { projectId: "" }, { projectId: 7 }]) {
      sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context } });
    }
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context } });
    expect(heard).toEqual([]);
    expect(sdk.playerOne.context()).toBeNull();
  });

  it("stamps nothing: a request is exactly { t, id, method, params }, whatever the context holds", async () => {
    const { sdk, gw } = await connected();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: CONTEXT } });
    void gw.request("arc.tree", { sessionKey: "agent:main:main" });
    const req = sdk.port.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(Object.keys(req).sort()).toEqual(["id", "method", "params", "t"]);
  });

  it("checks workspace openability through canOpen and resolves false for non-workspace kinds", async () => {
    const { sdk, gw } = await connected();
    await expect(gw.canOpen("chat", "agent:main:main")).resolves.toBe(false);
    await expect(gw.canOpen("workspace", "")).resolves.toBe(false);
    expect(sdk.port.postMessage).not.toHaveBeenCalled();

    const pending = gw.canOpen("workspace", "workspace://ws-1/notes.md");
    const sent = sdk.port.postMessage.mock.calls[0]?.[0] as { t: string; id: string; kind: string; ref: string };
    expect(sent).toMatchObject({ t: APP_PORT_KINDS.canOpen, kind: "workspace", ref: "workspace://ws-1/notes.md" });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.canOpenRes, id: sent.id, allowed: true } });
    await expect(pending).resolves.toBe(true);
  });

  it("is named, with every other SDK method, by the typed d.ts that ships beside it", () => {
    expect(DTS).toHaveLength(1);
    const dts = DTS[0];
    for (const name of [
      "connect", "request", "on", "onStatus", "onTheme", "open", "canOpen", "openChat", "setView", "popout",
      "captureVoice", "onNavigate", "context", "onContextChange", "onShow", "setCount", "ContextSnapshot", "instanceId", "theme", "status",
      "new-chat", "prompt", "skills",
    ]) {
      expect(dts, name).toMatch(new RegExp(`\\b${name}\\b`));
    }
    for (const field of ["projectId", "allProjects", "projectName", "agentId", "sessionKey", "person", "theme", "locale"]) {
      expect(dts, `ContextSnapshot.${field}`).toMatch(new RegExp(`\\b${field}\\b`));
    }
  });

  it("reads and freezes allProjects and projectName from host context, clearing projectName when allProjects is true", async () => {
    const { sdk } = await connected();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: { ...CONTEXT, allProjects: true, projectName: "Home" } } });
    expect(sdk.playerOne.context()).toMatchObject({ projectId: "proj-a", allProjects: true, projectName: null });
    expect(Object.isFrozen(sdk.playerOne.context())).toBe(true);
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.context, context: { ...CONTEXT, allProjects: false, projectName: "Home" } } });
    expect(sdk.playerOne.context()).toMatchObject({ projectId: "proj-a", allProjects: false, projectName: "Home" });
  });

  it("handles host->frame navigate with validated entryId and host-delegated captureVoice over the port", async () => {
    const { sdk, gw } = await connected();
    const navigated: Array<{ entryId: string }> = [];
    const off = gw.onNavigate((target) => navigated.push(target));
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.navigate, entryId: "entry-42" } });
    off();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.navigate, entryId: "entry-99" } });
    expect(navigated).toEqual([{ entryId: "entry-42" }]);
    expect(Object.isFrozen(navigated[0])).toBe(true);

    const textPromise = gw.captureVoice({ mode: "dictate" });
    const req1 = sdk.port.postMessage.mock.calls.at(-1)?.[0] as { t: string; id: string; mode: string };
    expect(req1).toMatchObject({ t: APP_PORT_KINDS.voiceCapture, mode: "dictate" });
    expect("agentId" in req1).toBe(false);
    sdk.port.onmessage?.({
      data: { t: APP_PORT_KINDS.voiceCaptureRes, id: req1.id, ok: true, result: { kind: "text", text: "Looks good" } },
    });
    await expect(textPromise).resolves.toBe("Looks good");

    const attPromise = gw.captureVoice({ mode: "record" });
    const req2 = sdk.port.postMessage.mock.calls.at(-1)?.[0] as { t: string; id: string };
    const attachment = {
      workspaceId: "ws-1",
      path: "attachments/2026/dec/15/voice-note.webm",
      fileName: "voice-note.webm",
      mimeType: "audio/webm",
      size: 4096,
      origin: "voice-recorder",
    };
    sdk.port.onmessage?.({
      data: { t: APP_PORT_KINDS.voiceCaptureRes, id: req2.id, ok: true, result: { kind: "attachment", attachment } },
    });
    await expect(attPromise).resolves.toEqual(attachment);

    const cancelPromise = gw.captureVoice();
    const req3 = sdk.port.postMessage.mock.calls.at(-1)?.[0] as { t: string; id: string };
    sdk.port.onmessage?.({
      data: { t: APP_PORT_KINDS.voiceCaptureRes, id: req3.id, ok: true, result: null },
    });
    await expect(cancelPromise).resolves.toBeNull();
  });

  it("hears host->frame show messages through PlayerOne.onShow without disturbing view messages", async () => {
    const sdk = runSdk();
    const shown: string[] = [];
    const off = sdk.playerOne.onShow((view) => shown.push(view));
    expect(sdk.playerOne.onShow(42 as never)).toBeTypeOf("function");

    sdk.message({ source: sdk.parent, data: { type: APP_CONNECTED, instanceId: ID }, ports: [sdk.port] });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show, view: "tasks" } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show, view: "" } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show, view: 42 } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.view, query: "tab=activity" } });
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show, view: "decisions" } });
    off();
    sdk.port.onmessage?.({ data: { t: APP_PORT_KINDS.show, view: "activity" } });
    expect(shown).toEqual(["tasks", "decisions"]);
  });

  it("posts app->host count messages through PlayerOne.setCount and ignores invalid counts or unconnected calls", async () => {
    const unconnected = runSdk();
    unconnected.playerOne.setCount("tasks", 3);
    expect(unconnected.port.postMessage).not.toHaveBeenCalled();

    const { sdk, gw } = await connected();
    sdk.playerOne.setCount("tasks", 3);
    sdk.playerOne.setCount("tasks", 0);
    sdk.playerOne.setCount("", 2);
    sdk.playerOne.setCount(42, 2);
    sdk.playerOne.setCount("tasks", -1);
    sdk.playerOne.setCount("tasks", 1.5);
    sdk.playerOne.setCount("tasks", Number.NaN);
    sdk.playerOne.setCount("tasks", Number.POSITIVE_INFINITY);
    sdk.playerOne.setCount("tasks", "3");
    gw.setView("tab=tasks");
    expect(sdk.port.postMessage.mock.calls).toEqual([
      [{ t: APP_PORT_KINDS.count, view: "tasks", n: 3 }],
      [{ t: APP_PORT_KINDS.count, view: "tasks", n: 0 }],
      [{ t: APP_PORT_KINDS.view, query: "tab=tasks" }],
    ]);
  });
});

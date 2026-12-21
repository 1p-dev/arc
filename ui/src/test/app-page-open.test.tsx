import { render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import { APP_WINDOW_OPEN_MESSAGE } from "@/components/apps/app-open-actions";
import { readComposerDraft } from "@/lib/composer-drafts";

/**
 * An app on its page asking to open a chat, an agent or a job, end to end through the page's real host, relay and
 * opener: only what the page's own connection says the person may open is opened, a chat only in the app's own
 * project and out of the Trash, and nothing an app sends reaches any other route. The frame is faked here to hand
 * the page its port at once (`app-page.test.tsx` runs the real one).
 */

const ID = "7".repeat(32);
const SESSION = { credential: "appcred_" + "b".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };

const gw = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  catalogue: {} as Record<string, { trashed?: boolean; projectId?: string }>,
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));
type FakePort = { postMessage: ReturnType<typeof vi.fn>; onmessage: null | ((event: { data: unknown }) => void); close: () => void };
/** A new port each test: a host the last test left closing never holds this test's. */
const newPort = (): FakePort => ({ postMessage: vi.fn(), onmessage: null, close: () => {} });
const frame = vi.hoisted(() => ({ port: null as unknown as FakePort }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ scopeProjectId: "proj-a", lastProjectId: "proj-a" }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ title, onPort, elementRef }: { title: string; onPort: (port: unknown) => void; elementRef?: { current: HTMLIFrameElement | null } }) => {
    const own = useRef<HTMLIFrameElement | null>(null);
    useEffect(() => onPort(frame.port), [onPort]);
    // The person's press is in this app: its frame has the page's focus, as after a click in it (once, on mount).
    useEffect(() => {
      if (elementRef) elementRef.current = own.current;
      own.current?.focus();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <iframe ref={own} data-testid="app-frame" title={title} tabIndex={0} />;
  },
}));

import AppPage from "@/pages/AppPage";
import { AppWindowOpenListener } from "@/components/apps/AppWindowOpenListener";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });

const lastLocation = vi.hoisted(() => ({ state: undefined as unknown }));

function Elsewhere() {
  const loc = useLocation();
  lastLocation.state = loc.state;
  return <p>At {loc.pathname}</p>;
}

async function openApp(at = "/apps/arc/arc-live") {
  const rendered = render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/apps/arc/:name" element={<AppPage />} />
        <Route path="/apps/project/:projectId/:name" element={<AppPage />} />
        <Route path="*" element={<Elsewhere />} />
      </Routes>
    </MemoryRouter>,
  );
  const found = await screen.findByTestId("app-frame");
  // The page wires the app's port in an effect once its host is ready, which may be a render after the frame shows. An
  // app speaks only once it has its port, so a test does too: it waits for the wiring, not for wall time. (Sending
  // before it was the flake: the ask was dropped unread, 3 of 38 cases at random, 5d06abdb's review of #404.)
  await waitFor(() => expect(frame.port.onmessage).not.toBeNull());
  return Object.assign(found, { unmount: rendered.unmount });
}

/** What the app sends over its port. */
const fromApp = (data: unknown) => frame.port.onmessage?.({ data });
const callsOf = (name: string) => gw.request.mock.calls.filter(([method]) => method === name);
const catalogueReads = () => callsOf("session_index.get");
/** The calls that open the app: bare, the page first asks the runtime which arc the project opens on (`arc.target`). */
const OPENING = new Set(["arc.target", "apps.get", "apps.session.mint"]);
/** Every call the page's own connection made after the app was opened. */
const checks = () => gw.request.mock.calls.filter(([method]) => !OPENING.has(method as string));
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
const stillOnApp = () => {
  expect(screen.getByTestId("app-frame")).toBeInTheDocument();
  expect(screen.queryByText(/^At /)).toBeNull();
};

beforeEach(() => {
  // The person's hand is on the page (a click in the frame activates it); jsdom has no user activation of its own.
  Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
  vi.useFakeTimers({ toFake: ["Date"] });
  frame.port = newPort();
  lastLocation.state = undefined;
  gw.catalogue = {
    "agent:main:main": { trashed: false, projectId: "proj-a" },
    "agent:main:binned": { trashed: true, projectId: "proj-a" },
    "agent:main:elsewhere": { trashed: false, projectId: "proj-b" },
  };
  gw.answers = {
    "apps.get": res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "An arc as it runs.", places: ["page"] } } }),
    "apps.session.mint": res(SESSION),
    "arc.target": res({ ok: true, pretend: false, chat: null, notSetUp: false }),
    "agents.list": res({ defaultId: "main", agents: [{ id: "main", name: "Main" }, { id: "arc-coder", name: "Coder" }] }),
  };
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string, params: { sessionKey?: string; jobId?: string }) => {
    if (method === "session_index.get") {
      const row = params.sessionKey ? gw.catalogue[params.sessionKey] : undefined;
      return res({ session: row ? { sessionKey: params.sessionKey, ...row } : null });
    }
    if (method === "job.get") return res({ job: params.jobId === "job_1" || params.jobId === "job_b" ? { id: params.jobId } : null });
    if (method === "project.links.list") return res({ links: [{ projectId: "proj-a", entityType: "job", entityId: "job_1" }] });
    return gw.answers[method] ?? res({ ok: true });
  });
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

/** The opener takes one ask a second: the next ask in a test comes a second later. */
const aSecondLater = () => vi.setSystemTime(Date.now() + 1000);

describe("an app opened as a page", () => {
  it("mints its session in the project the person has selected, and tells the frame Arc's look and its context before its status", async () => {
    await openApp();
    expect(callsOf("apps.session.mint")).toEqual([["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-a" }]]);
    await waitFor(() => expect(frame.port.postMessage).toHaveBeenCalled());
    const sent = frame.port.postMessage.mock.calls.map(([message]) => (message as { t: string }).t);
    expect(sent.slice(0, 3)).toEqual(["theme", "context", "status"]);
    expect(frame.port.postMessage.mock.calls[0]).toEqual([{ t: "theme", mode: "light" }]);
    expect(frame.port.postMessage.mock.calls[2]).toEqual([{ t: "status", status: "connected" }]);
  });
});

describe("an app asking its page to open something", () => {
  it("opens a chat in the app's project, after asking the page's own connection", async () => {
    await openApp();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
    expect(await screen.findByText("At /chat/agent/main/main")).toBeInTheDocument();
    expect(catalogueReads()).toEqual([["session_index.get", { sessionKey: "agent:main:main" }]]);
  });

  it.each([
    ["a chat in another project", "agent:main:elsewhere"],
    ["a chat in the Trash", "agent:main:binned"],
    ["a chat the person does not have", "agent:main:someone-elses"],
  ])("stays on the app for %s", async (_why, ref) => {
    await openApp();
    fromApp({ t: "open", kind: "chat", ref });
    await waitFor(() => expect(catalogueReads()).toHaveLength(1));
    await settle();
    stillOnApp();
  });

  it("opens an agent on the person's agents list at its page, and stays for one that is not", async () => {
    await openApp();
    fromApp({ t: "open", kind: "agent", ref: "someone-else" });
    await waitFor(() => expect(callsOf("agents.list")).toHaveLength(1));
    await settle();
    stillOnApp();
    aSecondLater();
    fromApp({ t: "open", kind: "agent", ref: "arc-coder" });
    expect(await screen.findByText("At /agents/arc-coder")).toBeInTheDocument();
  });

  it("opens a job job.get finds at its page, and stays for one it does not", async () => {
    await openApp();
    fromApp({ t: "open", kind: "job", ref: "job_404" });
    await waitFor(() => expect(callsOf("job.get")).toHaveLength(1));
    await settle();
    stillOnApp();
    aSecondLater();
    fromApp({ t: "open", kind: "job", ref: "job_1" });
    expect(await screen.findByText("At /jobs/job_1")).toBeInTheDocument();
    expect(callsOf("job.get")).toEqual([
      ["job.get", { jobId: "job_404" }],
      ["job.get", { jobId: "job_1" }],
    ]);
  });

  it("stays on the app for a job another project holds, though job.get finds it", async () => {
    await openApp();
    fromApp({ t: "open", kind: "job", ref: "job_b" });
    await waitFor(() => expect(callsOf("project.links.list")).toHaveLength(1));
    await settle();
    stillOnApp();
    expect(callsOf("project.links.list")).toEqual([["project.links.list", { projectId: "proj-a", entityType: "job" }]]);
  });

  it("opens nothing, and checks nothing, while the person has no hand on the page", async () => {
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true });
    await openApp();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main", draft: "The second logo." });
    fromApp({ t: "open", kind: "agent", ref: "arc-coder" });
    await settle();
    expect(checks()).toEqual([]);
    stillOnApp();
    expect(readComposerDraft("agent:main:main")).toBeNull();
  });

  it("opens a chat with its draft written in the chat's composer draft, never sent", async () => {
    await openApp();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main", draft: "The second logo." });
    expect(await screen.findByText("At /chat/agent/main/main")).toBeInTheDocument();
    expect(readComposerDraft("agent:main:main")).toBe("The second logo.");
    expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("chat.send");
  });

  it("writes no draft for a chat it does not open", async () => {
    await openApp();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:elsewhere", draft: "The second logo." });
    await waitFor(() => expect(catalogueReads()).toHaveLength(1));
    await settle();
    stillOnApp();
    expect(readComposerDraft("agent:main:elsewhere")).toBeNull();
  });

  it.each([
    ["the old shape", { t: "open", chat: "agent:main:main" }],
    ["a route that is not a chat", { t: "open", kind: "chat", ref: "/admin" }],
    ["traversal out of the chat route", { t: "open", kind: "chat", ref: "agent:main:../../admin" }],
    ["an encoded parent", { t: "open", kind: "chat", ref: "agent:main:%2e%2e" }],
    ["a blank chat's route", { t: "open", kind: "chat", ref: "agent:main" }],
    ["a full address", { t: "open", kind: "chat", ref: "https://evil.example.com/" }],
    ["an agent id with traversal", { t: "open", kind: "agent", ref: "../admin" }],
    ["a job id with a query", { t: "open", kind: "job", ref: "job_1?x=1" }],
    ["an unknown kind", { t: "open", kind: "page", ref: "/admin" }],
    ["a draft with an agent", { t: "open", kind: "agent", ref: "arc-coder", draft: "Yes." }],
    ["a draft with a right-to-left override", { t: "open", kind: "chat", ref: "agent:main:main", draft: "Yes ‮" }],
    ["a path riding along", { t: "open", kind: "chat", ref: "agent:main:main", path: "/admin" }],
    ["a forged message of another shape", { type: "player-one-app:open", kind: "chat", ref: "agent:main:main" }],
  ])("never asks or leaves for a crafted ask: %s", async (_why, data) => {
    await openApp();
    fromApp(data);
    await settle();
    expect(checks()).toEqual([]);
    stillOnApp();
  });

  it("starts a new chat through useStartChat with the install's differently named main agent, current projectId, prompt and skills", async () => {
    gw.answers["agents.list"] = res({
      defaultId: "nova",
      agents: [
        { id: "nova", name: "Nova" },
        { id: "arc-coder", name: "Coder" },
      ],
    });
    await openApp();
    fromApp({ t: "open", kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] });
    const landed = await screen.findByText(/^At \/chat\/agent\/nova\/aa\//);
    expect(landed).toBeInTheDocument();
    expect(callsOf("agents.list")).toHaveLength(1);
    const assignCalls = callsOf("session_index.assignInitial");
    expect(assignCalls).toHaveLength(1);
    expect(assignCalls[0][1]).toMatchObject({
      sessionKey: expect.stringMatching(/^agent:nova:aa:/),
      projectId: "proj-a",
    });
    expect(lastLocation.state).toEqual({
      kickoff: {
        text: "Help me start an arc.",
        skills: ["arc-router"],
      },
    });
    const sessionKey = (assignCalls[0][1] as { sessionKey: string }).sessionKey;
    expect(readComposerDraft(sessionKey)).toBeNull();
  });

  it("refuses a new-chat ask when agents.list has no valid default agent or names an unlisted agent", async () => {
    gw.answers["agents.list"] = res({ defaultId: "missing", agents: [{ id: "nova", name: "Nova" }] });
    await openApp();
    fromApp({ t: "open", kind: "new-chat", ref: "", prompt: "Help me start an arc.", skills: ["arc-router"] });
    await waitFor(() => expect(callsOf("agents.list")).toHaveLength(1));
    await settle();
    stillOnApp();
    expect(callsOf("session_index.assignInitial")).toEqual([]);

    aSecondLater();
    fromApp({ t: "open", kind: "new-chat", ref: "hidden-agent", prompt: "Help me start an arc.", skills: ["arc-router"] });
    await waitFor(() => expect(callsOf("agents.list")).toHaveLength(2));
    await settle();
    stillOnApp();
    expect(callsOf("session_index.assignInitial")).toEqual([]);
  });

  it("checks a flood of opens once, and opens only the first", async () => {
    await openApp();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
    for (let i = 0; i < 100; i += 1) fromApp({ t: "open", kind: "chat", ref: `agent:main:flood-${i}` });
    expect(await screen.findByText("At /chat/agent/main/main")).toBeInTheDocument();
    await settle();
    expect(catalogueReads()).toEqual([["session_index.get", { sessionKey: "agent:main:main" }]]);
  });

  it("does not hear a window message of the same shape from another origin: only the app's port carries an ask", async () => {
    await openApp();
    const shapes = [
      { t: "open", kind: "chat", ref: "agent:main:main" },
      { t: "open", chat: "agent:main:main" },
      { type: APP_WINDOW_OPEN_MESSAGE, ask: { kind: "chat", ref: "agent:main:main" } },
    ];
    for (const data of shapes) {
      window.dispatchEvent(new MessageEvent("message", { data, origin: "https://evil.example.com", source: window }));
      window.dispatchEvent(new MessageEvent("message", { data, origin: "null" }));
    }
    await settle();
    expect(checks()).toEqual([]);
    stillOnApp();
  });
});

describe("an app asking its page to open an outside page (link, A-1126-29)", () => {
  let windowOpen: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
  });
  afterEach(() => {
    windowOpen.mockRestore();
  });

  it("opens an https address in a new tab with no opener, asks the page's connection nothing, and stays on the app", async () => {
    await openApp();
    const at = window.location.href;
    fromApp({ t: "open", kind: "link", ref: "https://example.com/a?b=1#c" });
    await waitFor(() => expect(windowOpen).toHaveBeenCalledTimes(1));
    expect(windowOpen).toHaveBeenCalledWith("https://example.com/a?b=1#c", "_blank", "noopener,noreferrer");
    await settle();
    expect(checks()).toEqual([]);
    stillOnApp();
    expect(window.location.href).toBe(at);
  });

  it("opens nothing while the person has no hand on the page", async () => {
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true });
    await openApp();
    fromApp({ t: "open", kind: "link", ref: "https://example.com/" });
    await settle();
    expect(windowOpen).not.toHaveBeenCalled();
    stillOnApp();
  });

  it.each([
    ["http", "http://example.com/x"],
    ["a script address", "javascript:alert(document.domain)"],
    ["a data address", "data:text/html,<script>alert(1)</script>"],
    ["a mail address", "mailto:sam@example.com"],
    ["one of Arc's own paths", "/admin"],
    ["a protocol-relative address", "//evil.example.com/"],
    ["a user name and password", "https://sam:x@example.com/"], // secret-scan-ok
  ])("opens nothing for %s", async (_why, ref) => {
    await openApp();
    fromApp({ t: "open", kind: "link", ref });
    await settle();
    expect(windowOpen).not.toHaveBeenCalled();
    expect(checks()).toEqual([]);
    stillOnApp();
  });

  // 5d06abdb's review of #404 (26 Nov 2026): activation from a keystroke anywhere in Arc let a hostile app open tabs, and
  // move the main pane, while the person typed in the chat's composer. An ask is taken only while the app's frame has focus.
  it("opens nothing, a chat or a link, while the person's focus is outside the app, as when typing in the chat's composer", async () => {
    await openApp();
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();
    fromApp({ t: "open", kind: "link", ref: "https://example.com/a" });
    aSecondLater();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
    await settle();
    expect(windowOpen).not.toHaveBeenCalled();
    expect(catalogueReads()).toEqual([]);
    stillOnApp();
    composer.remove();
  });

  // Frank, 26 Nov 2026 16:23. A project's app is the owner's own too.
  it("opens an outside page for a project's own app as for one of Arc's", async () => {
    await openApp("/apps/project/11111111-1111-4111-8111-111111111111/arc-live");
    fromApp({ t: "open", kind: "link", ref: "https://example.com/a" });
    await waitFor(() => expect(windowOpen).toHaveBeenCalledTimes(1));
    expect(windowOpen).toHaveBeenCalledWith("https://example.com/a", "_blank", "noopener,noreferrer");
    stillOnApp();
  });

  it("opens one tab for a flood of links", async () => {
    await openApp();
    for (let i = 0; i < 100; i += 1) fromApp({ t: "open", kind: "link", ref: `https://example.com/${i}` });
    await waitFor(() => expect(windowOpen).toHaveBeenCalledTimes(1));
    await settle();
    expect(windowOpen.mock.calls).toEqual([["https://example.com/0", "_blank", "noopener,noreferrer"]]);
  });

  it("opens a chat when a real click's open arrives just before iframe focus settles", async () => {
    const appFrame = await openApp();
    // Simulate first click into an unfocused OOPIF where port.onmessage beats parent focus update.
    appFrame.blur();
    expect(document.activeElement).not.toBe(appFrame);
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
    appFrame.focus();
    window.dispatchEvent(new Event("blur"));
    expect(await screen.findByText("At /chat/agent/main/main")).toBeInTheDocument();
  });

  it("refuses a chat open sent with no click (no user activation) even when iframe focus settles", async () => {
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true });
    const appFrame = await openApp();
    appFrame.blur();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
    appFrame.focus();
    window.dispatchEvent(new Event("blur"));
    await settle();
    expect(catalogueReads()).toEqual([]);
    stillOnApp();
  });

  it("aborts a pending focus wait on unmount without leaking window blur listeners", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    try {
      const appFrame = await openApp();
      appFrame.blur();
      const beforeAdds = addSpy.mock.calls.filter(([type]) => type === "blur").length;
      fromApp({ t: "open", kind: "chat", ref: "agent:main:main" });
      const afterAdds = addSpy.mock.calls.filter(([type]) => type === "blur");
      expect(afterAdds.length).toBe(beforeAdds + 1);
      const listener = afterAdds.at(-1)?.[1];

      appFrame.unmount();
      await settle();

      expect(removeSpy.mock.calls.some(([type, fn]) => type === "blur" && fn === listener)).toBe(true);
      window.dispatchEvent(new Event("blur"));
      await settle();
      expect(catalogueReads()).toEqual([]);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe("an app's own window handing a new-chat ask to the main window (AppWindowOpenListener)", () => {
  it("checks a named ref against agents.list, refusing an unlisted agent and opening a listed one", async () => {
    gw.answers["agents.list"] = res({
      defaultId: "nova",
      agents: [{ id: "nova", name: "Nova" }],
    });
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AppWindowOpenListener />
        <Routes>
          <Route path="/" element={<p>Main window</p>} />
          <Route path="*" element={<Elsewhere />} />
        </Routes>
      </MemoryRouter>,
    );

    const postFromAppWindow = (ask: unknown) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          source: window,
          data: { type: APP_WINDOW_OPEN_MESSAGE, ask },
        }),
      );
    };

    // Unlisted/hidden named agent must be checked against agents.list and refused.
    postFromAppWindow({ kind: "new-chat", ref: "hidden-agent", prompt: "Help me start an arc.", skills: ["arc-router"] });
    await waitFor(() => expect(callsOf("agents.list")).toHaveLength(1));
    await settle();
    expect(screen.getByText("Main window")).toBeInTheDocument();
    expect(screen.queryByText(/^At /)).toBeNull();
    expect(callsOf("session_index.assignInitial")).toEqual([]);

    // Listed named agent passes agents.list and starts the chat through useStartChat.
    postFromAppWindow({ kind: "new-chat", ref: "nova", prompt: "Help me start an arc.", skills: ["arc-router"] });
    expect(await screen.findByText(/^At \/chat\/agent\/nova\/aa\//)).toBeInTheDocument();
    expect(callsOf("agents.list")).toHaveLength(2);
  });
});

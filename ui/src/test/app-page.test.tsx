import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoutesFromChildren, matchRoutes, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_READY } from "@/components/apps/app-frame-protocol";
import { resetAppPagesSnapshotForTests } from "@/components/pages/useAppPages";
import type { ResponseFrame } from "@/gateway/types";

/**
 * `/apps/arc/<name>`: one of Arc's own apps as a page. Opening it reads the app and mints its session on the page's
 * own connection, then frames the instance with the page's query passed on; leaving the page closes the app.
 */

const ID = "7".repeat(32);
const CREDENTIAL = "appcred_" + "b".repeat(32);
const SESSION = { credential: CREDENTIAL, instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };

const gw = vi.hoisted(() => ({
  status: "connected",
  answers: {} as Record<string, unknown>,
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));
const sockets = vi.hoisted(() => ({ opened: [] as Array<{ url: string; credential: string }>, close: vi.fn() }));
const projectState = vi.hoisted(() => ({
  value: {
    ready: true,
    scopeProjectId: "proj-a" as string | undefined,
    lastProjectId: "proj-a",
    allProjects: false,
    projects: [{ id: "proj-a", name: "Home" }, { id: "proj-b", name: "Player One" }],
  },
}));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => projectState.value,
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: ({ url, credential }: { url: string; credential: string }) => {
    sockets.opened.push({ url, credential });
    return { status: "connecting", request: vi.fn(), close: sockets.close };
  },
}));

// The Dashboard's own page reads a dozen live sources; here only where `/dashboard` goes matters.
vi.mock("@/components/dashboard/DashboardHome", () => ({ DashboardHome: () => <div data-testid="dashboard-home" /> }));
vi.mock("@/components/dashboard/board/KanbanBoardHome", () => ({
  KanbanBoardHome: () => <div data-testid="kanban-board-home" />,
}));
vi.mock("@/components/dashboard/board/DashboardDataProvider", () => ({
  DashboardDataProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useSharedDashboardData: () => null,
}));

import AppPage from "@/pages/AppPage";
import DashboardPage from "@/pages/Dashboard";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });
const manifest = (places: string[]) => res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "An arc as it runs.", places } } });

function openAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/apps/arc/:name" element={<AppPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  resetAppPagesSnapshotForTests();
  projectState.value = {
    ready: true,
    scopeProjectId: "proj-a",
    lastProjectId: "proj-a",
    allProjects: false,
    projects: [{ id: "proj-a", name: "Home" }, { id: "proj-b", name: "Player One" }],
  };
  sockets.opened.length = 0;
  sockets.close.mockClear();
  gw.answers = {
    "apps.get": manifest(["page"]),
    "apps.session.mint": res(SESSION),
    "session_index.get": res({ session: { sessionKey: "agent:main:main", projectId: "proj-a" } }),
    "arc.target": res({ ok: true, pretend: false, chat: null, notSetUp: false }),
  };
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => gw.answers[method] ?? res({ ok: true }));
});

describe("the app page", () => {
  it("reads the app, mints its session on the page's own connection and frames the instance with the page's query", async () => {
    const view = openAt("/apps/arc/arc-live?chat=agent:main:main");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/?chat=agent%3Amain%3Amain`);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    // The heading follows the frame by one effect (the page learns the app's title from the frame's state), so wait.
    expect(await screen.findByRole("heading", { name: "Live arc" })).toBeInTheDocument();
    expect(gw.request.mock.calls).toEqual([
      // The chat the page names says which project the app opens in, before the app is read.
      ["session_index.get", { sessionKey: "agent:main:main" }],
      ["apps.get", { ref: { source: "arc", name: "arc-live" } }],
      ["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-a" }],
    ]);
    expect(sockets.opened).toEqual([{ url: "wss://arc.example.com/ws", credential: CREDENTIAL }]);
    view.unmount();
    expect(sockets.close).toHaveBeenCalled();
  });

  it("opens nothing for a name that is not an app's", async () => {
    for (const path of ["/apps/arc/..%2Fadmin", "/apps/arc/Arc-Live", "/apps/arc/%2e%2e", "/apps/arc/a%2Fb"]) {
      const view = openAt(path);
      expect(await screen.findByRole("alert"), path).toHaveTextContent("There is no app with that name.");
      view.unmount();
    }
    expect(gw.request).not.toHaveBeenCalled();
    expect(sockets.opened).toEqual([]);
  });

  it("does not open an app that is not made to be a page", async () => {
    gw.answers["apps.get"] = manifest(["panel"]);
    openAt("/apps/arc/arc-live");
    expect(await screen.findByRole("alert")).toHaveTextContent("not made to open as a page");
    // Live arc opened bare asks the runtime which arc the project opens on first (`arc.target`); it names none here.
    expect(gw.request.mock.calls.map((call) => call[0])).toEqual(["arc.target", "apps.get"]);
  });

  it("says the runtime's own sentence when it will not mint, and frames nothing", async () => {
    gw.answers["apps.session.mint"] = res({ ok: false, code: "not_found", message: "There is no such app." });
    openAt("/apps/arc/arc-live");
    expect(await screen.findByRole("alert")).toHaveTextContent("There is no such app.");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("frames nothing when the runtime names a frame address that is not the instance's own", async () => {
    gw.answers["apps.session.mint"] = res({ ...SESSION, src: "https://evil.example.com/" });
    openAt("/apps/arc/arc-live");
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(document.querySelector("iframe")).toBeNull();
    expect(sockets.opened).toEqual([]);
  });
});

describe("Live arc opened bare, from the menu", () => {
  const ARC_ROOT = "agent:arc-lead:main";

  /** The gateway's answers, with `arc.target` as the runtime answers it and `session_index.get` answering each chat's project. */
  function answering(target: unknown, projects: Record<string, string>) {
    gw.request.mockImplementation(async (method: string, params?: { sessionKey?: string }) => {
      if (method === "arc.target") return target instanceof Error ? Promise.reject(target) : res(target);
      if (method === "session_index.get") {
        const projectId = params?.sessionKey ? projects[params.sessionKey] : undefined;
        return res(projectId ? { session: { sessionKey: params?.sessionKey, projectId } } : {});
      }
      return gw.answers[method] ?? res({ ok: true });
    });
  }

  it("stays in the selected concrete project instead of jumping to another project's arc in no-arc mode", async () => {
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, { [ARC_ROOT]: "proj-b" });
    openAt("/apps/arc/arc-live");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/`);
    expect(gw.request.mock.calls).toEqual([
      ["arc.target", { projectId: "proj-a" }],
      ["apps.get", { ref: { source: "arc", name: "arc-live" } }],
      ["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-a" }],
    ]);
  });

  it("in All projects mode, opens with the runtime's non-pretend arc chat so arc tabs show alongside cross-project lists", async () => {
    projectState.value = {
      ready: true,
      scopeProjectId: undefined,
      lastProjectId: "proj-a",
      allProjects: true,
      projects: [{ id: "proj-a", name: "Home" }, { id: "proj-b", name: "Player One" }],
    };
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, { [ARC_ROOT]: "proj-b" });
    openAt("/apps/arc/arc-live");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/?chat=agent%3Aarc-lead%3Amain`);
    // On All projects it asks for the Default Project's arc: the last project selected may be a pretend one.
    expect(gw.request.mock.calls).toEqual([
      ["arc.target", { projectId: "00000000-0000-0000-0000-000000000000" }],
      ["session_index.get", { sessionKey: ARC_ROOT }],
      ["apps.get", { ref: { source: "arc", name: "arc-live" } }],
      ["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-b" }],
    ]);
  });

  function openDashboardAt(path: string) {
    let at = "";
    function Where() {
      at = `${useLocation().pathname}${useLocation().search}`;
      return null;
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[path]}>
          <Where />
          <Routes>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/dashboard/:itemId" element={<DashboardPage />} />
            <Route path="/apps/arc/:name" element={<AppPage />} />
            <Route path="/inbox/*" element={<p data-testid="inbox-page" />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return () => at;
  }

  it("shows no arc tabs before arc.target settles, then appends Organization, Tasks, and Decisions once an arc is found", async () => {
    let resolveTarget: ((value: ResponseFrame) => void) | null = null;
    gw.request.mockImplementation(async (method: string) => {
      if (method === "arc.target") {
        return new Promise<ResponseFrame>((resolve) => {
          resolveTarget = resolve;
        });
      }
      return gw.answers[method] ?? res({ ok: true });
    });

    openDashboardAt("/dashboard");
    // While settling, only Board, Running, and Activity appear (no flash of arc tabs on no-arc installs).
    expect([...document.querySelectorAll("[data-tab-header-tabs] button")].map((b) => b.textContent)).toEqual([
      "Board",
      "Running",
      "Activity",
    ]);
    expect(screen.queryByRole("button", { name: "Organization" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();

    // Once arc.target settles with an arc, the three arc tabs are appended on the right.
    expect(resolveTarget).not.toBeNull();
    resolveTarget!(res({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }));
    await waitFor(() => {
      expect([...document.querySelectorAll("[data-tab-header-tabs] button")].map((b) => b.textContent)).toEqual([
        "Board",
        "Running",
        "Activity",
        "Organization",
        "Tasks",
        "Decisions",
      ]);
    });
  });

  it("keeps a deep-linked arc tab (/dashboard/tasks) in place without redirecting or flashing DashboardHome while settling", async () => {
    let resolveTarget: ((value: ResponseFrame) => void) | null = null;
    gw.request.mockImplementation(async (method: string) => {
      if (method === "arc.target") {
        return new Promise<ResponseFrame>((resolve) => {
          resolveTarget = resolve;
        });
      }
      return gw.answers[method] ?? res({ ok: true });
    });

    const at = openDashboardAt("/dashboard/tasks");
    // Deep-linked /dashboard/tasks stays on /dashboard/tasks with Tasks selected and never flashes DashboardHome.
    expect(at()).toBe("/dashboard/tasks");
    expect(screen.queryByTestId("dashboard-home")).toBeNull();
    expect(screen.getByRole("button", { name: "Tasks" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "Organization" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();

    // After settling with an arc, all 5 tabs appear in order and Live arc mounts directly on tasks.
    resolveTarget!(res({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }));
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(at()).toBe("/dashboard/tasks");
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/?tab=tasks&single=1`);
    expect([...document.querySelectorAll("[data-tab-header-tabs] button")].map((b) => b.textContent)).toEqual([
      "Board",
      "Running",
      "Activity",
      "Organization",
      "Tasks",
      "Decisions",
    ]);
  });

  it("Dashboard (/dashboard) opens on Board without mounting Live arc, and hides arc-only tabs when there is no arc", async () => {
    answering({ ok: true, pretend: false, chat: null, notSetUp: false }, {});
    const at = openDashboardAt("/dashboard");
    expect(screen.getByTestId("kanban-board-home")).toBeInTheDocument();
    expect(screen.queryByTitle("Live arc")).toBeNull();
    expect(at()).toBe("/dashboard");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Running" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activity" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Organization" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();
    expect(gw.request.mock.calls.filter(([m]) => m === "apps.get" || m === "apps.session.mint")).toEqual([]);
  });

  it("Dashboard shows all 6 tabs when arc.target names an arc, shares one Live arc frame across views, and never queries journal.query itself", async () => {
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, {});
    const at = openDashboardAt("/dashboard/activity");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(at()).toBe("/dashboard/activity");
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/?tab=activity&single=1`);
    for (const label of ["Board", "Running", "Activity", "Organization", "Tasks", "Decisions"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(gw.request.mock.calls.filter(([m]) => m === "journal.query")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(at()).toBe("/dashboard/tasks");
    // Same frame stays mounted; no second session mint.
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(gw.request.mock.calls.filter(([m]) => m === "apps.session.mint")).toHaveLength(1);
  });

  it("hides Organization, Tasks, and Decisions when Live arc reports count('arc', 0) and brings them back on 1", async () => {
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, {});
    openDashboardAt("/dashboard/activity");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;

    // Complete the real AppFrame handshake to get the app's side of the MessagePort.
    let appPort: MessagePort | null = null;
    const frameWindow = frame.contentWindow as Window;
    const postSpy = vi.spyOn(frameWindow, "postMessage").mockImplementation((_data: unknown, _origin?: unknown, transfer?: unknown) => {
      const ports = transfer as MessagePort[] | undefined;
      if (ports?.[0]) appPort = ports[0];
    });
    window.dispatchEvent(new MessageEvent("message", { data: { type: APP_READY, instanceId: ID }, origin: "null", source: frameWindow }));
    postSpy.mockRestore();
    expect(appPort).not.toBeNull();

    // Initially all 6 tabs show from arc.target.
    for (const label of ["Board", "Running", "Activity", "Organization", "Tasks", "Decisions"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }

    // Live arc reports arc=0: Organization, Tasks, and Decisions hide.
    appPort!.postMessage({ t: "count", view: "arc", n: 0 });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Organization" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Running" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activity" })).toBeInTheDocument();

    // Live arc reports arc=1: Organization, Tasks, and Decisions come back.
    appPort!.postMessage({ t: "count", view: "arc", n: 1 });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Organization" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Tasks" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Decisions" })).toBeInTheDocument();
    });
    appPort!.close();
  });

  it("mounts one hidden Live arc frame on /dashboard when an arc exists so the Tasks count shows on first load without flashing", async () => {
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, {});
    const at = openDashboardAt("/dashboard");

    // Board stays visible while the shared Live arc frame mounts hidden in the background.
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(at()).toBe("/dashboard");
    expect(screen.getByTestId("kanban-board-home").closest("[data-page-slot]")).not.toHaveClass("hidden");
    expect(frame.closest("[data-page-slot]")).toHaveClass("hidden");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);

    // Complete the AppFrame handshake and post a Tasks count from the hidden frame.
    let appPort: MessagePort | null = null;
    const frameWindow = frame.contentWindow as Window;
    const postSpy = vi.spyOn(frameWindow, "postMessage").mockImplementation((_data: unknown, _origin?: unknown, transfer?: unknown) => {
      const ports = transfer as MessagePort[] | undefined;
      if (ports?.[0]) appPort = ports[0];
    });
    window.dispatchEvent(new MessageEvent("message", { data: { type: APP_READY, instanceId: ID }, origin: "null", source: frameWindow }));
    postSpy.mockRestore();
    expect(appPort).not.toBeNull();

    appPort!.postMessage({ t: "count", view: "tasks", n: 5 });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Tasks/ }).textContent).toBe("Tasks5");
    });

    // Opening Tasks reveals the same hidden frame without minting a second session.
    fireEvent.click(screen.getByRole("button", { name: /Tasks/ }));
    expect(at()).toBe("/dashboard/tasks");
    expect(frame.closest("[data-page-slot]")).not.toHaveClass("hidden");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(gw.request.mock.calls.filter(([m]) => m === "apps.session.mint")).toHaveLength(1);
    appPort!.close();
  });

  it("routes the Dashboard's own filters (?status=, ?kind=) to the Running tab", () => {
    const at = openDashboardAt("/dashboard?status=failed&kind=job");
    expect(screen.getByTestId("dashboard-home")).toBeInTheDocument();
    expect(at()).toBe("/dashboard/running?status=failed&kind=job");
  });

  // Frank, 17 Dec 2026: "the arc page still has the old inbox too". Its old links open the Inbox page, and Live arc
  // is never opened, nor its session minted, on the way.
  it("sends the old Inbox links (/dashboard?tab=inbox, ?entry=<id>) to the Inbox page, never through Live arc", async () => {
    for (const [from, to] of [
      ["/dashboard?tab=inbox", "/inbox"],
      ["/dashboard?entry=op_42", "/inbox/op_42"],
      ["/dashboard?entry=req%3A1.v2", "/inbox/req%3A1.v2"],
      ["/dashboard?tab=inbox&entry=op_42", "/inbox/op_42"],
      // An entry id the Inbox would not read as one (bad shape, or a tab's name) opens the list.
      ["/dashboard?entry=", "/inbox"],
      ["/dashboard?entry=..%2Fescape", "/inbox"],
      ["/dashboard?entry=history", "/inbox"],
    ]) {
      cleanup();
      gw.request.mockClear();
      const at = openDashboardAt(from);
      await screen.findByTestId("inbox-page");
      expect([from, at()]).toEqual([from, to]);
      expect([from, document.querySelector("iframe"), gw.request.mock.calls]).toEqual([from, null, []]);
    }
  });

  it("sends Live arc's own old Inbox links (/apps/arc/arc-live?tab=inbox, ?entry=<id>) to the Inbox page", async () => {
    for (const [from, to] of [
      ["/apps/arc/arc-live?tab=inbox", "/inbox"],
      ["/apps/arc/arc-live?entry=op_42", "/inbox/op_42"],
      ["/apps/arc/arc-live?chat=agent%3Amain%3Amain&tab=inbox&entry=op_42", "/inbox/op_42"],
    ]) {
      cleanup();
      gw.request.mockClear();
      const at = openDashboardAt(from);
      await screen.findByTestId("inbox-page");
      expect([from, at()]).toEqual([from, to]);
      expect([from, document.querySelector("iframe"), gw.request.mock.calls]).toEqual([from, null, []]);
    }
  });

  it("redirects /dashboard?tab=decisions and /apps/arc/arc-live?tab=<view> to /dashboard/<view> in single mode", async () => {
    answering({ ok: true, pretend: false, chat: ARC_ROOT, notSetUp: false }, {});
    const at = openDashboardAt("/dashboard?tab=decisions");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(at()).toBe("/dashboard/decisions");
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/?tab=decisions&single=1`);

    for (const view of ["activity", "organization", "tasks", "decisions"]) {
      cleanup();
      const loc = openDashboardAt(`/apps/arc/arc-live?tab=${view}`);
      const viewFrame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
      expect([view, loc()]).toEqual([view, `/dashboard/${view}`]);
      expect([view, viewFrame.getAttribute("src")]).toEqual([view, `/__files__/app_${ID}/?tab=${view}&single=1`]);
    }
  });

  it("opens as before, in the selected project with no chat, when no arc has written", async () => {
    answering({ ok: true, pretend: false, chat: null, notSetUp: false }, {});
    openAt("/apps/arc/arc-live");
    const frame = (await screen.findByTitle("Live arc")) as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(`/__files__/app_${ID}/`);
    expect(gw.request.mock.calls).toEqual([
      ["arc.target", { projectId: "proj-a" }],
      ["apps.get", { ref: { source: "arc", name: "arc-live" } }],
      ["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-a" }],
    ]);
  });

  it("opens nothing, and guesses no arc itself, when the runtime's answer cannot be had", async () => {
    answering(new Error("refused"), {});
    openAt("/apps/arc/arc-live");
    expect(await screen.findByRole("status")).toHaveTextContent("could not tell which arc to open");
    expect(gw.request.mock.calls.map((call) => call[0])).toEqual(["arc.target"]);
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("asks the runtime nothing when the page names its chat", async () => {
    openAt("/apps/arc/arc-live?chat=agent:main:main");
    await screen.findByTitle("Live arc");
    const calls = gw.request.mock.calls.map((call) => call[0]);
    expect(calls).not.toContain("arc.target");
    expect(calls).not.toContain("journal.query");
  });
});

describe("the route table", () => {
  it(
    "routes /apps/arc/<name> to the app page and /dashboard/<itemId> to the Dashboard page",
    async () => {
      // App.tsx starts the current URL's page chunk as it loads: a path only the catch-all matches keeps that small.
      window.history.replaceState(null, "", "/__app-page-test__");
      const { appRoutes } = (await import("@/App")) as { appRoutes: ReactElement<{ children: ReactNode }> };
      expect(isValidElement(appRoutes)).toBe(true);
      const routes = createRoutesFromChildren(appRoutes.props.children);
      const matched = matchRoutes(routes, "/apps/arc/arc-live") ?? [];
      expect(matched.map((match) => match.route.path)).toContain("/apps/arc/:name");
      expect(matched.at(-1)?.params.name).toBe("arc-live");
      const dashTab = matchRoutes(routes, "/dashboard/tasks") ?? [];
      expect(dashTab.map((match) => match.route.path)).toContain("/dashboard/:itemId");
      expect(dashTab.at(-1)?.params.itemId).toBe("tasks");
    },
    60_000,
  );
});

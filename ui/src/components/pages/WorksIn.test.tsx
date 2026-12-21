/** @vitest-environment jsdom */

import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import type { AppContext } from "@/components/apps/app-frame-protocol";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { PageView } from "./PageView";
import type { AppPage } from "./page-types";
import {
  APPS_SITE_WIDE_CONFIRM,
  resolveSiteWideConfirmPrompt,
  siteWideConfirmReason,
} from "./site-wide-confirm";

const P1 = "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b";
const P2 = "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c";
const HT = "8f4a5dbc-6e7a-4b9c-9d2e-3f4a5b6c7d8e";
const ID = "9".repeat(32);
const SESSION = {
  credential: "appcred_" + "f".repeat(32), // secret-scan-ok
  instanceId: ID,
  src: `/__files__/app_${ID}/`,
  expiresAt: Date.now() + 15 * 60_000,
};

const gw = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
  socketUrl: "wss://arc.example.com/ws",
}));

const projectState = vi.hoisted(() => ({
  value: {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c",
    lastProjectId: "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c",
    projects: [
      { id: "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b", name: "Player One" },
      { id: "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c", name: "Home" },
      { id: "8f4a5dbc-6e7a-4b9c-9d2e-3f4a5b6c7d8e", name: "Harness Testing" },
    ],
  },
}));

const postedContexts = vi.hoisted(() => [] as AppContext[]);

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => projectState.value,
}));

vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({
    status: "connected",
    request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })),
    close: () => undefined,
  }),
}));

vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({
    src,
    title,
    onPort,
  }: {
    src: string;
    title: string;
    onPort: (port: { postMessage: (msg: unknown) => void; onmessage: null; close: () => void }) => void;
  }) => {
    useEffect(() => {
      onPort({
        postMessage: (msg: unknown) => {
          const rec = msg as { t?: string; context?: AppContext };
          if (rec?.t === "context" && rec.context) {
            postedContexts.push(rec.context);
          }
        },
        onmessage: null,
        close: () => undefined,
      });
    }, [onPort]);
    return <div data-testid="app-frame" data-src={src} data-title={title} />;
  },
}));

const res = (payload: unknown, ok = true): ResponseFrame =>
  ({ type: "res", id: "1", ok, payload }) as ResponseFrame;

describe("siteWideConfirmReason and resolveSiteWideConfirmPrompt", () => {
  it("mirrors runtime siteWideConfirmReason order and effective project rules", () => {
    const projectRef = { source: "project" as const, projectId: HT, name: "probe" };
    const arcRef = { source: "arc" as const, name: "arc-live" };

    // external_app wins even when the project is also pretend
    expect(
      siteWideConfirmReason({
        ref: projectRef,
        scopeProjectId: P1,
        isThisInstallations: () => false,
        isPretendProject: () => true,
      }),
    ).toBe("external_app");

    // project ref checks its own projectId, not scopeProjectId
    expect(
      siteWideConfirmReason({
        ref: projectRef,
        scopeProjectId: P1,
        isThisInstallations: () => true,
        isPretendProject: (id) => id === HT,
      }),
    ).toBe("pretend_project");

    // arc ref checks scopeProjectId
    expect(
      siteWideConfirmReason({
        ref: arcRef,
        scopeProjectId: HT,
        isThisInstallations: () => true,
        isPretendProject: (id) => id === HT,
      }),
    ).toBe("pretend_project");

    expect(
      siteWideConfirmReason({
        ref: arcRef,
        scopeProjectId: P1,
        isThisInstallations: () => true,
        isPretendProject: (id) => id === HT,
      }),
    ).toBeNull();
  });

  it("asks only when unconfirmed and required, skipping ordinary apps and already-confirmed apps", async () => {
    const projects = [
      { id: P1, name: "Player One" },
      { id: HT, name: "Harness Testing" },
    ];
    const probeRef = { source: "project" as const, projectId: HT, name: "probe-results" };
    const spendRef = { source: "project" as const, projectId: P1, name: "spend-by-project" };
    const extRef = { source: "project" as const, projectId: P1, name: "price-watch" };

    const makeGateway = (confirmed: Record<string, unknown> = {}) => ({
      request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "ui.prefs.get") {
          return res({ prefs: { "apps.siteWide": { v: 1, confirmed } } });
        }
        if (method === "arc.target") {
          return res({ ok: true, pretend: params?.projectId === HT, chat: null, notSetUp: false });
        }
        return res({ ok: true });
      }),
    });

    // Ordinary project app -> no confirm needed
    await expect(
      resolveSiteWideConfirmPrompt({
        gateway: makeGateway(),
        what: { kind: "app", ref: spendRef },
        app: { title: "Spend by project", trust: "project" } as AppListRow,
        fallbackTitle: "Spend",
        currentProjectId: P1,
        projects,
      }),
    ).resolves.toBeNull();

    // Pretend project app -> pretend_project confirm with project name
    await expect(
      resolveSiteWideConfirmPrompt({
        gateway: makeGateway(),
        what: { kind: "app", ref: probeRef },
        app: { title: "Probe results", trust: "project" } as AppListRow,
        fallbackTitle: "Probe results",
        currentProjectId: P1,
        projects,
      }),
    ).resolves.toEqual({
      reason: "pretend_project",
      appRef: probeRef,
      appTitle: "Probe results",
      projectName: "Harness Testing",
    });

    // Already confirmed once in apps.siteWide -> no second confirm
    await expect(
      resolveSiteWideConfirmPrompt({
        gateway: makeGateway({
          [`project/${HT}/probe-results`]: {
            appKey: `project/${HT}/probe-results`,
            confirmedAt: "2026-12-19T12:00:00.000Z",
            deviceId: "dev-1",
          },
        }),
        what: { kind: "app", ref: probeRef },
        app: { title: "Probe results", trust: "project" } as AppListRow,
        fallbackTitle: "Probe results",
        currentProjectId: P1,
        projects,
      }),
    ).resolves.toBeNull();

    // External app -> external_app confirm
    await expect(
      resolveSiteWideConfirmPrompt({
        gateway: makeGateway(),
        what: { kind: "app", ref: extRef },
        app: { title: "Price watch", trust: "external" } as AppListRow,
        fallbackTitle: "Price watch",
        currentProjectId: P1,
        projects,
      }),
    ).resolves.toEqual({
      reason: "external_app",
      appRef: extRef,
      appTitle: "Price watch",
    });
  });
});

describe("PageView whole-site minting, context, and site_wide_not_confirmed fallback", () => {
  beforeEach(() => {
    postedContexts.length = 0;
    projectState.value = {
      enabled: true,
      ready: true,
      allProjects: false,
      scopeProjectId: P2,
      lastProjectId: P2,
      projects: [
        { id: P1, name: "Player One" },
        { id: P2, name: "Home" },
        { id: HT, name: "Harness Testing" },
      ],
    };
    gw.request.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("mints a whole-site project app tab with its pageId and itemId and gives it allProjects: true while this-project tabs stay pinned", async () => {
    gw.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "apps.get") {
        return res({
          ok: true,
          app: {
            ok: true,
            manifest: { title: "Spend by project", description: "", places: ["page"] },
          },
        });
      }
      if (method === "apps.session.mint") {
        return res({
          ...SESSION,
          ...(params?.itemId === "spend-site" ? { siteWide: true } : {}),
        });
      }
      return res({ ok: true });
    });

    const page: AppPage = {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        {
          id: "spend-site",
          title: "Spend",
          scope: "site",
          what: { kind: "app", ref: { source: "project", projectId: P1, name: "spend-by-project" } },
        },
        {
          id: "spend-proj",
          title: "Local spend",
          scope: "project",
          what: { kind: "app", ref: { source: "project", projectId: P1, name: "spend-by-project" } },
        },
      ],
    };

    const { rerender } = render(
      <MemoryRouter initialEntries={["/dashboard/spend-site"]}>
        <PageView page={page} activeItemId="spend-site" onSelectItem={vi.fn()} />
      </MemoryRouter>,
    );

    await screen.findByTestId("app-frame");
    const mintCalls = gw.request.mock.calls
      .filter(([method]) => method === "apps.session.mint")
      .map(([, params]) => params);
    expect(mintCalls).toEqual([
      {
        source: "project",
        projectId: P1,
        name: "spend-by-project",
        pageId: "dashboard",
        itemId: "spend-site",
      },
    ]);

    // Whole-site project app ignores the project pin and receives allProjects: true, projectName: null
    expect(postedContexts.at(-1)).toMatchObject({
      allProjects: true,
      projectName: null,
    });

    // Switching to the "project" tab mints with its own itemId and stays pinned to P1 with allProjects: false
    postedContexts.length = 0;
    rerender(
      <MemoryRouter initialEntries={["/dashboard/spend-proj"]}>
        <PageView page={page} activeItemId="spend-proj" onSelectItem={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const calls = gw.request.mock.calls
        .filter(([method]) => method === "apps.session.mint")
        .map(([, params]) => params);
      expect(calls).toContainEqual({
        source: "project",
        projectId: P1,
        name: "spend-by-project",
        pageId: "dashboard",
        itemId: "spend-proj",
      });
    });
    await waitFor(() =>
      expect(postedContexts.at(-1)).toMatchObject({
        projectId: P1,
        allProjects: false,
        projectName: "Player One",
      }),
    );
  });

  it("shows the matching confirm dialog when runtime mint refuses with site_wide_not_confirmed (pretend_project), confirms and remints on Continue", async () => {
    let confirmed = false;
    const probeRef = { source: "project" as const, projectId: HT, name: "probe-results" };
    gw.request.mockImplementation(async (method: string) => {
      if (method === "apps.get") {
        return res({
          ok: true,
          app: {
            ok: true,
            manifest: { title: "Probe results", description: "", places: ["page"] },
          },
        });
      }
      if (method === "apps.session.mint") {
        if (!confirmed) {
          return res({
            ok: false,
            code: "site_wide_not_confirmed",
            reason: "pretend_project",
            message:
              "Whole-site access for an app in a pretend project requires one-time operator confirmation because it can read every project's records.",
          });
        }
        return res({ ...SESSION, siteWide: true });
      }
      if (method === APPS_SITE_WIDE_CONFIRM) {
        confirmed = true;
        return res({
          ok: true,
          confirm: {
            appKey: `project/${HT}/probe-results`,
            confirmedAt: "2026-12-19T12:00:00.000Z",
            deviceId: "dev-1",
          },
        });
      }
      return res({ ok: true });
    });

    const page: AppPage = {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        {
          id: "probe",
          title: "Probe results",
          scope: "site",
          what: { kind: "app", ref: probeRef },
        },
      ],
    };

    render(
      <MemoryRouter initialEntries={["/dashboard/probe"]}>
        <PageView page={page} activeItemId="probe" onSelectItem={vi.fn()} />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Let Probe results see every project?")).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "Harness Testing keeps tests away from your real arc. Set to whole site, this app can read every project's records. Continue?",
      ),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

    await waitFor(() =>
      expect(gw.request).toHaveBeenCalledWith(APPS_SITE_WIDE_CONFIRM, { ref: probeRef }),
    );
    await screen.findByTestId("app-frame");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the external_app confirm dialog on site_wide_not_confirmed and reverts to This project on Keep without confirming", async () => {
    const extRef = { source: "project" as const, projectId: P1, name: "price-watch" };
    const onKeepItemToProject = vi.fn();

    gw.request.mockImplementation(async (method: string) => {
      if (method === "apps.get") {
        return res({
          ok: true,
          app: {
            ok: true,
            manifest: { title: "Price watch", description: "", places: ["page"] },
          },
        });
      }
      if (method === "apps.session.mint") {
        return res({
          ok: false,
          code: "site_wide_not_confirmed",
          reason: "external_app",
          message:
            "Whole-site access for this app requires one-time operator confirmation because it is not from this installation.",
        });
      }
      return res({ ok: true });
    });

    const page: AppPage = {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        {
          id: "prices",
          title: "Price watch",
          scope: "site",
          what: { kind: "app", ref: extRef },
        },
      ],
    };

    render(
      <MemoryRouter initialEntries={["/dashboard/prices"]}>
        <PageView
          page={page}
          activeItemId="prices"
          onSelectItem={vi.fn()}
          onKeepItemToProject={onKeepItemToProject}
        />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Let Price watch see every project?")).toBeInTheDocument();
    expect(within(dialog).getByText("This app will see every project. Allow?")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep to this project" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(gw.request).not.toHaveBeenCalledWith(APPS_SITE_WIDE_CONFIRM, expect.anything());
    expect(onKeepItemToProject).toHaveBeenCalledWith("prices");
  });

  it("opens a whole-site Live arc tab without the pretend pin even when the selected project is pretend", async () => {
    gw.request.mockImplementation(async (method: string) => {
      if (method === "apps.get") {
        return res({
          ok: true,
          app: {
            ok: true,
            manifest: { title: "Live arc", description: "", places: ["page"] },
          },
        });
      }
      if (method === "apps.session.mint") {
        return res({ ...SESSION, siteWide: true });
      }
      return res({ ok: true });
    });

    const page: AppPage = {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        {
          id: "activity",
          title: "Activity",
          scope: "site",
          what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "activity" },
        },
      ],
    };

    render(
      <MemoryRouter initialEntries={["/dashboard/activity"]}>
        <PageView
          page={page}
          activeItemId="activity"
          onSelectItem={vi.fn()}
          arcTarget={{ settled: true, failed: false, notSetUp: false, pretend: true, chat: "agent:main:pretend-chat" }}
        />
      </MemoryRouter>,
    );

    await screen.findByTestId("app-frame");
    const mintCalls = gw.request.mock.calls
      .filter(([method]) => method === "apps.session.mint")
      .map(([, params]) => params);
    expect(mintCalls).toEqual([
      {
        source: "arc",
        name: "arc-live",
        projectId: P2,
        pageId: "dashboard",
        itemId: "activity",
      },
    ]);
    expect(postedContexts.at(-1)).toMatchObject({
      allProjects: true,
      projectName: null,
    });
  });
});

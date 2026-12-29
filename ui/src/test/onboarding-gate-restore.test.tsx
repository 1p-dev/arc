/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OnboardingGate,
  PRE_ACCOUNT_RESTORE_PATH,
  ReadinessProvider,
  isPreAccountRestorePath,
} from "@/components/setup/OnboardingGate";
import { GatewayContext } from "@/gateway/store";
import type { GatewaySnapshot } from "@/gateway/types";
import { fakeGateway, installBlobReaders } from "./backup-fixtures";

const mocks = vi.hoisted(() => ({
  providersEmbedded: null as boolean | null,
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: ({
    embedded,
    onProviderAdded,
  }: {
    embedded?: boolean;
    onProviderAdded?: () => void;
  }) => {
    mocks.providersEmbedded = Boolean(embedded);
    return (
      <div data-testid="providers-section" data-embedded={String(Boolean(embedded))}>
        <button type="button" onClick={onProviderAdded}>
          connect-provider
        </button>
      </div>
    );
  },
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));
vi.mock("@/hooks/useWakeLock", () => ({
  useWakeLock: () => undefined,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: [{ id: "default", name: "Default" }],
    selectedProjectId: "default",
    setSelectedProjectId: vi.fn(),
    pinnedProjectIds: new Set(),
  }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
}));

function Where() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function makeGateway(opts: {
  onboarding: GatewaySnapshot["onboarding"];
  handlers?: Record<string, (params?: Record<string, unknown>) => unknown>;
}) {
  const gw = fakeGateway(opts.handlers ?? {});
  const mutable = gw as unknown as {
    status: string;
    serverInfo: { version: string; host: string; connId: string };
    features: { methods: string[]; events: string[] };
    snapshot: GatewaySnapshot;
    onStatus: (fn: (status: string) => void) => () => void;
  };
  mutable.status = "connected";
  mutable.serverInfo = { version: "4.1.0-test", host: "gw.example.test", connId: "conn-1" };
  mutable.features = { methods: ["job.list", "backup.import.status"], events: [] };
  mutable.snapshot = {
    presence: [],
    health: { ok: true, agents: [] },
    onboarding: opts.onboarding,
  };
  mutable.onStatus = () => () => {};
  return gw;
}

function renderGate(gw: ReturnType<typeof makeGateway>, initialEntries: string[] = ["/"]) {
  return render(
    <GatewayContext.Provider value={gw as never}>
      <MemoryRouter initialEntries={initialEntries}>
        <ReadinessProvider>
          <OnboardingGate>
            <div data-testid="normal-app">normal-app</div>
          </OnboardingGate>
        </ReadinessProvider>
        <Where />
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

beforeEach(() => {
  installBlobReaders();
  localStorage.clear();
  mocks.providersEmbedded = null;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("OnboardingGate pre-account restore", () => {
  it("matches only the full Restore path before an account exists", () => {
    expect(isPreAccountRestorePath("/admin/backups/restore")).toBe(true);
    expect(isPreAccountRestorePath("/admin/backups/restore/")).toBe(true);
    expect(isPreAccountRestorePath("/admin/backups/restore/chosen")).toBe(false);
    expect(isPreAccountRestorePath("/admin/backups")).toBe(false);
    expect(isPreAccountRestorePath("/")).toBe(false);
  });

  it("shows the quiet Restore a backup button for the owner, opens Restore, and returns to provider setup", async () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
      },
    });

    renderGate(gw, ["/"]);

    const providers = await screen.findByTestId("providers-section");
    expect(providers.dataset.embedded).toBe("true");
    expect(
      screen.getByText("Moving from another Arc, or have a backup? Restore it before you connect an AI account."),
    ).toBeInTheDocument();

    const restoreButton = screen.getByRole("link", { name: "Restore a backup" });
    expect(restoreButton).toHaveAttribute("href", PRE_ACCOUNT_RESTORE_PATH);

    fireEvent.click(restoreButton);

    expect(await screen.findByRole("heading", { level: 1, name: "Restore" })).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent(PRE_ACCOUNT_RESTORE_PATH);
    expect(screen.queryByTestId("normal-app")).not.toBeInTheDocument();

    const backLink = screen.getByRole("link", { name: "Connect a provider instead" });
    expect(backLink.querySelector("svg")).not.toBeNull();
    fireEvent.click(backLink);

    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/");
  });

  it("opens directly on /admin/backups/restore before an account, and keeps /restore/chosen closed", async () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
      },
    });

    const direct = renderGate(gw, ["/admin/backups/restore"]);
    expect(await screen.findByRole("heading", { level: 1, name: "Restore" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect a provider instead" })).toBeInTheDocument();
    direct.unmount();

    renderGate(gw, ["/admin/backups/restore/chosen"]);
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Restore" })).not.toBeInTheDocument();
  });

  it("blocks Import chosen items and selective backups before an account is connected", async () => {
    const baseSummary = {
      sourceRuntimeVersion: "4.1.0",
      sourceInstanceLabel: "old-arc",
      counts: { chat: 2 },
      restoredBytes: 2048,
      hasInstanceEntity: false,
      includesSecrets: false,
      encrypted: true,
    };

    const cases: Array<{
      name: string;
      importId: string;
      preview: Record<string, unknown>;
      expectedHeading: string;
    }> = [
      {
        name: "selective backup (chosen items)",
        importId: "impselective1",
        preview: {
          fullRestore: false,
          summary: baseSummary,
          blockers: [],
          brings: [],
          leftBehind: [],
          counts: { new: 2, collision: 0, missingDep: 0 },
          projectMappings: [],
          requiresTargetProject: false,
          projects: [],
        },
        expectedHeading: "This backup holds chosen items, not a whole Arc.",
      },
      {
        name: "too old full backup",
        importId: "imptooold1",
        preview: {
          fullRestore: true,
          summary: { ...baseSummary, hasInstanceEntity: true },
          blockers: [{ code: "too_old", detail: null }],
          brings: [],
          leftBehind: [],
        },
        expectedHeading: "This backup is too old for this version of Arc",
      },
      {
        name: "instance in use refusal",
        importId: "impinuse1",
        preview: {
          fullRestore: true,
          summary: { ...baseSummary, hasInstanceEntity: true },
          blockers: [{ code: "not_fresh", detail: null }],
          fresh: { fresh: false, findings: [] },
          brings: [],
          leftBehind: [],
        },
        expectedHeading: "A full restore needs a new, empty instance",
      },
      {
        name: "unrestorable full backup",
        importId: "impunrestorable1",
        preview: {
          fullRestore: true,
          summary: { ...baseSummary, hasInstanceEntity: true },
          blockers: [{ code: "integrity", detail: { instanceOnly: true } }],
          brings: [],
          leftBehind: [],
        },
        expectedHeading: "This backup can't be restored whole",
      },
    ];

    for (const c of cases) {
      const gw = makeGateway({
        onboarding: {
          hasCredentials: false,
          onboarded: false,
          canRestoreBeforeAccount: true,
        },
        handlers: {
          "backup.import.status": () => ({
            importId: c.importId,
            status: "previewed",
            phase: "previewing",
            source: "upload",
            progress: { entitiesDone: 0, entitiesTotal: 2 },
            parts: [],
            preview: c.preview,
            hold: null,
            checklist: [],
            error: null,
          }),
        },
      });

      const view = renderGate(gw, [`/admin/backups/restore?import=${c.importId}`]);
      expect(await screen.findByText(c.expectedHeading), c.name).toBeInTheDocument();
      expect(
        screen.getByText("To import chosen items from it, connect a provider first."),
        c.name,
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Import chosen items" }), c.name).not.toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Import chosen items" }), c.name).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Start over" }), c.name).toBeInTheDocument();
      view.unmount();
    }
  });

  it("keeps a restored backup with no AI account on its result, what stayed out, and Go live without covering it", async () => {
    let released = false;
    const goLiveSpy = vi.fn(() => {
      released = true;
      return { enabled: [], failed: [], restarting: false };
    });
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
        pendingRestoreImportId: "impnoacct1",
      },
      handlers: {
        "onboard.status": () => ({
          hasCredentials: false,
          canRestoreBeforeAccount: true,
          ...(released ? {} : { pendingRestoreImportId: "impnoacct1" }),
        }),
        "backup.import.status": () => ({
          importId: "impnoacct1",
          status: "applied",
          phase: "done",
          source: "upload",
          progress: { entitiesDone: 4, entitiesTotal: 4 },
          parts: [],
          preview: {
            fullRestore: true,
            summary: {
              sourceRuntimeVersion: "4.1.0",
              sourceInstanceLabel: "old-arc",
              counts: { agent: 1, workspace: 2, chat: 2, instance: 1 },
              restoredBytes: 4096,
              hasInstanceEntity: true,
              includesSecrets: false,
              encrypted: true,
            },
            blockers: [],
            brings: [],
            leftBehind: [],
          },
          hold: {
            importId: "impnoacct1",
            createdAt: "2026-12-25T17:00:00.000Z",
            items: [{ kind: "scheduledTask", id: "t1", name: "Morning digest" }],
            releasedAt: released ? "2026-12-25T17:05:00.000Z" : null,
          },
          notRestored: {
            engram: { names: ["Engram", "its workspace"], total: 2 },
            collidingChats: { names: ["Old Arc welcome"], total: 1 },
            alreadyHere: { names: [], total: 0 },
            missingDep: { names: [], total: 0 },
            other: { items: [], total: 0 },
          },
          checklist: [
            {
              kind: "goLive",
              label: "Make sure the old Arc is stopped, then press Go live",
              link: "/admin/backups/restore?import=impnoacct1",
              done: released,
              detail: null,
            },
            {
              kind: "rePairA2a",
              label: "Rotate your share links",
              link: "/admin/connections/shared-by-you",
              done: false,
              detail: null,
            },
          ],
          error: null,
        }),
        "backup.import.golive": goLiveSpy,
      },
    });

    // Even when opening `/` after restart, the first screen does not cover the restore result or Go live.
    renderGate(gw, ["/"]);

    expect(await screen.findByRole("heading", { level: 2, name: "Restored" })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("/admin/backups/restore?import=impnoacct1");
    });
    expect(screen.getByText(/Old Arc welcome/)).toBeInTheDocument();
    expect(screen.getByText(/4 items restored of 5 in the backup\./)).toBeInTheDocument();

    // Links to gated routes stay plain text while pre-account so nothing leads nowhere.
    expect(screen.getByText("Rotate your share links").closest("a")).toBeNull();
    // Self-link to the restore page stays valid.
    expect(screen.getByText("Make sure the old Arc is stopped, then press Go live").closest("a")).toHaveAttribute(
      "href",
      "/admin/backups/restore?import=impnoacct1",
    );

    // Finished restore waiting for Go live: top link reads "Connect a provider" without "instead" or back arrow.
    const finishedLink = await screen.findByRole("link", { name: "Connect a provider" });
    expect(finishedLink).toHaveTextContent(/^Connect a provider$/);
    expect(finishedLink.querySelector("svg")).toBeNull();
    expect(screen.queryByRole("link", { name: "Connect a provider instead" })).not.toBeInTheDocument();

    // Go live works right from the pre-account Restore page and refreshes readiness.
    fireEvent.click(screen.getByRole("button", { name: "Go live" }));
    await waitFor(() => {
      expect(goLiveSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        screen.getByText(/Live: everything that was on at the old instance is switched back on here\./),
      ).toBeInTheDocument();
    });

    // Still finished (Restored and live): top link stays "Connect a provider" without arrow.
    const liveLink = screen.getByRole("link", { name: "Connect a provider" });
    expect(liveLink).toHaveTextContent(/^Connect a provider$/);
    expect(liveLink.querySelector("svg")).toBeNull();

    // Clicking "Connect a provider" explicitly reaches provider setup, and Restore href drops the released import.
    fireEvent.click(liveLink);
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/");
    expect(screen.getByRole("link", { name: "Restore a backup" })).toHaveAttribute("href", PRE_ACCOUNT_RESTORE_PATH);
  });

  it("keeps 'Connect a provider instead' with the back arrow while a restore is in progress and after starting another", async () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
      },
      handlers: {
        "backup.import.status": () => ({
          importId: "imprestarting1",
          status: "awaiting_restart",
          phase: "restarting",
          source: "upload",
          progress: { entitiesDone: 2, entitiesTotal: 5 },
          parts: [],
          preview: null,
          hold: null,
          checklist: [],
          error: null,
        }),
      },
    });

    const restartingView = renderGate(gw, ["/admin/backups/restore?import=imprestarting1"]);
    expect(await screen.findByText("Arc is restarting")).toBeInTheDocument();
    const duringLink = screen.getByRole("link", { name: "Connect a provider instead" });
    expect(duringLink.querySelector("svg")).not.toBeNull();
    restartingView.unmount();

    // On a finished restore, clicking "Restore another backup" returns to idle and restores the back arrow wording.
    const doneGw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
      },
      handlers: {
        "backup.import.status": () => ({
          importId: "impdone2",
          status: "applied",
          phase: "done",
          source: "upload",
          progress: { entitiesDone: 3, entitiesTotal: 3 },
          parts: [],
          preview: null,
          hold: null,
          checklist: [],
          error: null,
        }),
      },
    });

    renderGate(doneGw, ["/admin/backups/restore?import=impdone2"]);
    expect(await screen.findByRole("heading", { level: 2, name: "Restored" })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Connect a provider" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Connect a provider" }).querySelector("svg")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Restore another backup" }));
    const resetLink = await screen.findByRole("link", { name: "Connect a provider instead" });
    expect(resetLink.querySelector("svg")).not.toBeNull();
  });

  it("lands in the normal app when the instance already has an account (including hosted trial/plan or restored account)", () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: true,
        onboarded: false,
      },
    });

    renderGate(gw, ["/"]);

    expect(screen.getByTestId("normal-app")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Restore a backup" })).not.toBeInTheDocument();
  });

  it("opens the normal app right after a restore restart that brings an AI account", async () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: true,
      },
      handlers: {
        "backup.import.status": () => ({
          importId: "impwithacct1",
          status: "awaiting_restart",
          phase: "restarting",
          source: "upload",
          progress: { entitiesDone: 5, entitiesTotal: 5 },
          parts: [],
          preview: null,
          hold: null,
          checklist: [],
          error: null,
        }),
      },
    });

    const view = renderGate(gw, ["/admin/backups/restore?import=impwithacct1"]);
    expect(await screen.findByRole("heading", { level: 1, name: "Restore" })).toBeInTheDocument();
    expect(screen.queryByTestId("normal-app")).not.toBeInTheDocument();

    // Simulate reconnect to the restarted gateway now carrying the restored AI account.
    const mutable = gw as unknown as {
      serverInfo: { version: string; host: string; connId: string };
      snapshot: GatewaySnapshot;
    };
    mutable.serverInfo = { ...mutable.serverInfo, connId: "conn-2" };
    mutable.snapshot = {
      ...mutable.snapshot,
      onboarding: {
        hasCredentials: true,
        onboarded: true,
      },
    };

    view.rerender(
      <GatewayContext.Provider value={gw as never}>
        <MemoryRouter initialEntries={["/admin/backups/restore?import=impwithacct1"]}>
          <ReadinessProvider>
            <OnboardingGate>
              <div data-testid="normal-app">normal-app</div>
            </OnboardingGate>
          </ReadinessProvider>
          <Where />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    expect(await screen.findByTestId("normal-app")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Connect a provider instead" })).not.toBeInTheDocument();
  });

  it("shows nothing new to a non-owner on `/` or `/admin/backups/restore`", async () => {
    const gw = makeGateway({
      onboarding: {
        hasCredentials: false,
        onboarded: false,
        canRestoreBeforeAccount: false,
      },
    });

    const first = renderGate(gw, ["/"]);
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Restore a backup" })).not.toBeInTheDocument();
    first.unmount();

    renderGate(gw, ["/admin/backups/restore"]);
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1, name: "Restore" })).not.toBeInTheDocument();
  });
});

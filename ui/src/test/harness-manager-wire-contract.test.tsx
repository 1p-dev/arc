/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessPoolChip } from "@/components/pools/HarnessPoolChip";
import { clearEffectiveHarnessPoolCache } from "@/gateway/harnessManager";
import { forgetHarnessPools } from "@/gateway/harnessPool";

/**
 * End-to-end wire-contract tests against the REAL `createGatewayHarnessManagerSource(gw)`
 * (no `HarnessManagerSourceProvider` fake). Every fixture payload matches the exact JSON
 * emitted by the runtime PRs:
 * - #1377: `machines.list` / `machines.get`
 * - #1383: `harnesses.overview.get` + `harnesses.pool.effective`
 * - #1381: `harnesses.quota.get` / `harnesses.quota.refresh`
 * - #1386: `harnesses.signIns.list` / `harnesses.signIns.refresh` / `harnesses.signIns.reauth`
 * - Item 3: `machines.seatLimit.set`
 */

const state = vi.hoisted(() => {
  const request = vi.fn();
  const on = vi.fn(() => () => {});
  return {
    request,
    on,
    gateway: { status: "connected", request, on },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/pages/admin/AdminEndpoints", () => ({
  AdminEndpointsContent: () => <div data-testid="endpoints-stub">Endpoints stub</div>,
}));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";

const NOW = 1_797_300_000_000;

function makeWireFixtures() {
  let seatLimitWsl: number | null = 12;

  const poolsPayload = {
    defaultPoolId: "default",
    pools: [
      {
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:acct-a"],
        strategy: { kind: "inherit" },
        accountCount: 1,
        readyCount: 1,
        payerSummary: "Default Pool",
      },
      {
        id: "team-beta",
        name: "Team Beta Pool",
        isDefault: false,
        accountOrder: ["anthropic:acct-b"],
        strategy: { kind: "inherit" },
        accountCount: 1,
        readyCount: 1,
        payerSummary: "Team Beta",
      },
    ],
    agentPools: { "coder-claude": "default" },
  };

  // Exact wire shape of runtime PR #1383 (`harnesses.overview.get`).
  const overviewPayload = {
    now: NOW,
    coders: [
      {
        agentId: "coder-agy-a",
        name: "Coder A",
        harnessId: "antigravity",
        harnessName: "Antigravity CLI",
        transportMode: "machine-signed-in",
        machine: "workstation-linux",
        machineKind: "sidekick",
        machineOnline: true,
        mayChange: "anything",
        projects: [{ id: "proj-alpha", name: "Project Alpha", defaultPoolId: "default", defaultPoolName: "Default Pool" }],
        agentPoolId: null,
        machineSignIn: {
          storeId: "default",
          email: "coder-a@example.com",
          plan: "Ultra",
          isolated: true,
        },
        seat: { running: 2, limit: 12, queued: 0, resource: "machine:workstation-linux" },
        runningCount: 2,
        runningSessions: [
          { sessionKey: "agent:coder-agy-a:acp:s1", label: "Fix build", projectId: "proj-alpha", lastActivityAt: NOW - 10_000 },
        ],
      },
      {
        agentId: "coder-shared",
        name: "Shared Coder",
        harnessId: "claude",
        harnessName: "Claude Code",
        transportMode: "endpoint-routed",
        machine: "workstation-linux",
        machineKind: "sidekick",
        machineOnline: true,
        mayChange: "folder",
        projects: [
          { id: "proj-alpha", name: "Project Alpha", defaultPoolId: "default", defaultPoolName: "Default Pool" },
          { id: "proj-beta", name: "Project Beta", defaultPoolId: "team-beta", defaultPoolName: "Team Beta Pool" },
        ],
        agentPoolId: null,
        effectivePool: {
          poolId: "default",
          poolName: "Default Pool",
          source: "harness",
          unreadable: false,
        },
        effectivePoolByProject: {
          "proj-alpha": { poolId: "default", poolName: "Default Pool", source: "project", unreadable: false },
          "proj-beta": { poolId: "team-beta", poolName: "Team Beta Pool", source: "project", unreadable: false },
        },
        seat: { running: 1, limit: 12, queued: 0, resource: "machine:workstation-linux" },
        runningCount: 0,
        runningSessions: [],
      },
    ],
    projects: [
      { id: "proj-alpha", name: "Project Alpha", defaultPoolId: "default", defaultPoolName: "Default Pool" },
      { id: "proj-beta", name: "Project Beta", defaultPoolId: "team-beta", defaultPoolName: "Team Beta Pool" },
    ],
    availableMachines: [
      { name: "local", kind: "local", online: true, displayName: "local" },
      {
        name: "workstation-linux",
        kind: "sidekick",
        online: true,
        displayName: "Workstation Linux",
        nodeId: "node-linux",
      },
      {
        name: "workstation-win",
        kind: "sidekick",
        online: true,
        displayName: "Workstation Win",
        nodeId: "node-win",
      },
    ],
  };

  // Exact wire shape of runtime PR #1377 (`machines.list`).
  const buildMachinesPayload = () => ({
    now: NOW,
    machines: [
      {
        name: "workstation-linux",
        kind: "sidekick",
        nodeId: "node-linux",
        displayName: "Workstation Linux",
        online: true,
        connectionState: "online",
        platform: "linux",
        osLabel: "Ubuntu 24.04",
        runsCommands: true,
        setup: [{ name: "antigravity", kind: "harness", installed: true, signedIn: true, version: "1.5.30", checkedAt: NOW }],
        notes: "",
        runningCount: 2,
        queuedCount: 0,
        seatLimit: seatLimitWsl,
        seats: [
          {
            claimId: "claim-1",
            sessionKey: "agent:coder-agy-a:acp:s1",
            sessionLabel: "Fix build",
            agentId: "coder-agy-a",
            reason: "harness turn",
            kind: "shared",
            expiresAt: NOW + 60_000,
          },
        ],
      },
      {
        name: "workstation-win",
        kind: "sidekick",
        nodeId: "node-win",
        displayName: "Workstation Win",
        online: true,
        connectionState: "online",
        platform: "windows",
        osLabel: "Windows 11",
        runsCommands: true,
        setup: [{ name: "antigravity", kind: "harness", installed: true, signedIn: true, version: "1.5.30", checkedAt: NOW }],
        notes: "",
        runningCount: 1,
        queuedCount: 0,
        seatLimit: null,
        seats: [],
      },
      {
        name: "remote-box",
        kind: "ssh",
        online: false,
        connectionState: "unprobed",
        osLabel: "Linux SSH",
        runsCommands: false,
        setup: [],
        notes: "Build runner",
        runningCount: 0,
        queuedCount: 0,
        seatLimit: null,
        seats: [],
      },
    ],
    unlistedComputers: [
      {
        nodeId: "node-unlisted",
        displayName: "Spare laptop",
        connected: false,
        platform: "darwin",
      },
    ],
  });

  // Exact wire shape of runtime PR #1386 (`harnesses.signIns.list` / `.refresh`).
  const signInsPayload = {
    now: NOW,
    harness: "antigravity",
    signIns: [
      {
        id: "workstation-linux:default",
        storeId: "default",
        harness: "antigravity",
        machine: "workstation-linux",
        nodeId: "node-linux",
        storeKind: "default",
        isolated: true,
        label: "Isolated store",
        signedIn: true,
        email: "coder-a@example.com",
        plan: "Ultra",
        checkedAt: NOW - 5_000,
        probeStatus: "ok",
        agentIds: ["coder-agy-a"],
        limitHitsToday: 0,
      },
      {
        id: "workstation-win:file",
        storeId: "file",
        harness: "antigravity",
        machine: "workstation-win",
        nodeId: "node-win",
        storeKind: "file",
        isolated: true,
        label: "Isolated store",
        signedIn: true,
        email: "coder-b@example.com",
        plan: "Pro",
        checkedAt: NOW - 5_000,
        probeStatus: "ok",
        agentIds: [],
        limitHitsToday: 1,
      },
    ],
  };

  // Exact wire shape of runtime PR #1381 (`harnesses.quota.get` / `.refresh`).
  const quotaPayload = {
    harness: "antigravity",
    now: NOW,
    hold: { thresholdPercent: 10 },
    machines: [
      {
        nodeId: "node-linux",
        storeId: "default",
        displayName: "Workstation Linux",
        online: true,
        quota: {
          status: "ok",
          observedAt: NOW - 5_000,
          readAt: NOW - 5_000,
          groups: [
            {
              id: "gemini",
              name: "Gemini",
              minRemainingPercent: 55,
              holdingStarts: false,
              buckets: [
                { id: "weekly", name: "Weekly", window: "weekly", remainingPercent: 55, usedPercent: 45, remainingFraction: 0.55, resetAt: NOW + 86_400_000 },
                { id: "5h", name: "5-hour", window: "5h", remainingPercent: 85, usedPercent: 15, remainingFraction: 0.85, resetAt: NOW + 7_200_000 },
              ],
            },
          ],
        },
      },
      {
        nodeId: "node-win",
        storeId: "file",
        displayName: "Workstation Win",
        online: true,
        quota: {
          status: "not_reported",
          reason: "unsupported_version",
          groups: [],
        },
      },
    ],
  };

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params });
    switch (method) {
      case "pools.list":
        return { ok: true, payload: poolsPayload };
      case "harnesses.overview.get":
        return { ok: true, payload: overviewPayload };
      case "machines.list":
        return { ok: true, payload: buildMachinesPayload() };
      case "machines.seatLimit.set":
        seatLimitWsl = typeof params.limit === "number" ? params.limit : null;
        return { ok: true, payload: { ok: true, name: String(params.name), seatLimit: seatLimitWsl } };
      case "harnesses.signIns.list":
      case "harnesses.signIns.refresh":
        return { ok: true, payload: signInsPayload };
      case "harnesses.signIns.reauth":
        return {
          ok: true,
          payload: {
            ok: true,
            status: "started",
            machine: String(params.machine),
            nodeId: "node-linux",
            storeId: String(params.storeId),
            message: "Sign-in started on workstation-linux.",
          },
        };
      case "harnesses.quota.get":
      case "harnesses.quota.refresh":
        return { ok: true, payload: quotaPayload };
      case "harnesses.pool.effective":
        return {
          ok: true,
          payload: {
            sessionKey: String(params.sessionKey),
            harness: String(params.harness),
            projectId: "proj-beta",
            source: "project",
            poolId: "team-beta",
            poolName: "Team Beta Pool",
            unreadable: false,
          },
        };
      case "harnesses.pool.get": {
        const harness = String(params.harness ?? "claude");
        return {
          ok: true,
          payload: {
            harness,
            scope: `harness:${harness}`,
            transportMode: harness === "antigravity" ? "machine-signed-in" : "endpoint-routed",
            poolId: "default",
            poolName: "Default Pool",
            rule: null,
            onLimit: "fallover",
            list: [],
            pools: poolsPayload.pools,
            sessions: [],
            machines:
              harness === "antigravity"
                ? [{ nodeId: "node-linux", displayName: "Workstation Linux", online: true, signedIn: true, activeSessions: 2 }]
                : undefined,
            defaultMachineId: harness === "antigravity" ? "node-linux" : undefined,
            now: NOW,
          },
        };
      }
      case "routing.profiles.list":
        return { ok: true, payload: { profiles: [], defaultProfileId: "default" } };
      case "usage.status":
        return { ok: true, payload: { providers: [] } };
      default:
        return { ok: false, error: { message: `unknown method: ${method}` } };
    }
  });

  return { calls };
}

function renderAdminHarnesses(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/admin/harnesses" element={<AdminHarnesses />} />
        <Route path="/admin/harnesses/:harness" element={<AdminHarnesses />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.request.mockReset();
  forgetHarnessPools();
  clearEffectiveHarnessPoolCache();
});
afterEach(cleanup);

describe("Admin > Harnesses real gateway wire contract (PRs #1377, #1381, #1383, #1386)", () => {
  it("renders Coders tab from real harnesses.overview.get with project grouping and D-1214 multi-project warning", async () => {
    const { calls } = makeWireFixtures();
    renderAdminHarnesses("/admin/harnesses");

    expect(await screen.findByText("Coder A")).toBeTruthy();
    expect(screen.getByText("Shared Coder")).toBeTruthy();
    expect(screen.getAllByText("coder-a@example.com").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Project Alpha/).length).toBeGreaterThanOrEqual(1);
    // D-1214 rule: a coder linked to projects with different pools surfaces a warning badge and warning group.
    expect(screen.getByText("Projects with different pools")).toBeTruthy();
    expect(screen.getByText(/pay from different account pools/)).toBeTruthy();
    expect(document.querySelector('[data-tab-header-tabs="true"] [data-tab-warning-count="1"]')).toBeTruthy();
    expect(calls.some((c) => c.method === "harnesses.overview.get")).toBe(true);
  });

  it("renders Machines tab from real #1377/#1381/#1386 wire payloads (D-1215 isolated stores only), seat limit edit, reauth, and force refresh", async () => {
    const { calls } = makeWireFixtures();
    renderAdminHarnesses("/admin/harnesses?tab=machines");

    expect(await screen.findByText("workstation-linux")).toBeTruthy();
    expect(screen.getByText("workstation-win")).toBeTruthy();
    expect(screen.getByText("remote-box")).toBeTruthy();

    // #1381 quota rendered per sign-in.
    expect(screen.getByText("55% left this week")).toBeTruthy();
    expect(screen.getByText("85% left in 5h")).toBeTruthy();
    expect(screen.getByText(/Quota not reported by this computer yet\./)).toBeTruthy();

    // #1386 D-1215: Windows shows only the coders' own isolated file store (never any desktop app sign-in).
    const winFileRow = document.querySelector('[data-machine-signin="workstation-win:file"]')!;
    expect(winFileRow).toBeTruthy();
    expect(winFileRow.textContent).toContain("Isolated store");
    expect(document.body.textContent).not.toContain("Desktop app");
    expect(document.body.textContent).not.toContain("Shared with desktop app");

    // #1386 isolated stores wire Sign in again -> harnesses.signIns.reauth.
    const wslReauthBtn = document.querySelector<HTMLButtonElement>('[data-signin-reauth="workstation-linux:default"]')!;
    expect(wslReauthBtn).toBeTruthy();
    fireEvent.click(wslReauthBtn);
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "harnesses.signIns.reauth",
        params: { harness: "antigravity", machine: "workstation-linux", storeId: "default" },
      }),
    );

    // Item 3 optional seat limit -> machines.seatLimit.set (including clearing to null).
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-machine-seat-limit-btn="workstation-linux"]')!);
    const removeBtn = await screen.findByRole("button", { name: /Remove limit/i });
    fireEvent.click(removeBtn);
    await waitFor(() =>
      expect(calls).toContainEqual({
        method: "machines.seatLimit.set",
        params: { name: "workstation-linux", limit: null },
      }),
    );
    await waitFor(() => expect(screen.getAllByText("Limit (optional): None").length).toBeGreaterThanOrEqual(2));

    // Page Refresh on Machines tab triggers on-demand harnesses.signIns.refresh and harnesses.quota.refresh.
    fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));
    await waitFor(() => expect(calls.some((c) => c.method === "harnesses.signIns.refresh")).toBe(true));
    await waitFor(() => expect(calls.some((c) => c.method === "harnesses.quota.refresh")).toBe(true));
  });

  it("wires HarnessPoolChip through real createGatewayHarnessManagerSource to harnesses.pool.effective", async () => {
    const { calls } = makeWireFixtures();
    render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder-shared:acp:s9" />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(document.querySelector('[data-pool-source="project"]')).toBeTruthy(),
    );
    const link = document.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
    expect(link.getAttribute("data-pool-name")).toBe("Team Beta Pool");
    expect(link).toHaveAccessibleName("Account pool: Team Beta Pool, Project");
    expect(calls).toContainEqual({
      method: "harnesses.pool.effective",
      params: { sessionKey: "agent:coder-shared:acp:s9", harness: "claude" },
    });
  });

  it("marks a coder's pool unavailable on the fallback Coders path when harnesses.pool.get sets poolUnreadable", async () => {
    makeWireFixtures();
    const base = state.request.getMockImplementation()!;
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "harnesses.overview.get") {
        return { ok: false, error: { code: "unknown_method", message: "unknown method: harnesses.overview.get" } };
      }
      if (method === "agents.list") {
        return {
          ok: true,
          payload: {
            agents: [
              {
                id: "coder-fallback",
                name: "Fallback Coder",
                harness: {
                  id: "claude",
                  displayName: "Claude Code",
                  machine: "workstation-linux",
                  mayChange: "anything",
                  reach: "computer",
                  readOnly: false,
                },
              },
            ],
          },
        };
      }
      if (method === "agent.harness.get") {
        return { ok: true, payload: { choices: { machines: ["workstation-linux"] } } };
      }
      if (method === "harnesses.pool.get" && params.harness === "claude") {
        return {
          ok: true,
          payload: {
            harness: "claude",
            scope: "harness:claude",
            storedSettings: { state: "ok" },
            transportMode: "endpoint-routed",
            poolUnreadable: true,
            rule: null,
            onLimit: "fallover",
            list: [],
            pools: [],
            sessions: [],
            now: NOW,
          },
        };
      }
      return base(method, params);
    });

    renderAdminHarnesses("/admin/harnesses");

    expect(await screen.findByText("Fallback Coder")).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelector('[data-coder-warning-chip="coder-fallback"]')?.textContent).toContain("Pool unavailable");
      expect(document.querySelector('[data-coder-pays-with="coder-fallback"]')?.textContent).toBe("Pool unavailable");
    });
    const row = document.querySelector('[data-coder-row="coder-fallback"]') ?? document.body;
    expect(row.textContent).not.toContain("Default Pool");
  });
});

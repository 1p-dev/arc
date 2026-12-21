/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessManagerSourceProvider,
  type HarnessManagerDataSource,
  type HarnessesQuotaResponse,
  type HarnessesSignInsListResponse,
  type MachinesListResponse,
} from "@/gateway/harnessManager";
import { forgetHarnessPools, type HarnessPoolView } from "@/gateway/harnessPool";

const state = vi.hoisted(() => ({
  gateway: {
    httpBaseUrl: "https://mai.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({ rules: [] })),
    setTable: vi.fn(async () => ({ diagnostics: [] })),
    setModelSwitch: vi.fn(async () => {}),
  },
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/gateway/routing", async (original) => ({
  ...(await original<typeof import("@/gateway/routing")>()),
  useRoutingApi: () => state.routing,
}));
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";

const NOW = Date.UTC(2026, 11, 14, 22, 0, 0);
const HOUR = 3_600_000;

const AGY_POOL_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: "node-linux",
  machines: [
    {
      nodeId: "node-linux",
      displayName: "workstation-linux",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 2,
      staleSessions: 0,
    },
    {
      nodeId: "node-win",
      displayName: "workstation-win",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 1,
      staleSessions: 0,
    },
  ],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
};

const MACHINES_DATA: MachinesListResponse = {
  now: NOW,
  machines: [
    {
      name: "workstation-linux",
      kind: "sidekick",
      nodeId: "node-linux",
      online: true,
      connectionState: "online",
      osLabel: "Ubuntu 24.04",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 2,
      seatLimit: 12,
      seats: [{ sessionKey: "agent:agy-alpha:acp:s1", agentId: "agy-alpha" }],
    },
    {
      name: "workstation-win",
      kind: "sidekick",
      nodeId: "node-win",
      online: true,
      connectionState: "online",
      osLabel: "Windows 11",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 1,
      seatLimit: null,
      seats: [{ sessionKey: "agent:agy-beta:acp:s2", agentId: "agy-beta" }],
    },
    {
      name: "local",
      kind: "local",
      online: true,
      connectionState: "online",
      osLabel: "This server",
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    },
    {
      name: "remote-box",
      kind: "ssh",
      online: false,
      connectionState: "unprobed",
      osLabel: "Ubuntu 22.04",
      runsCommands: false,
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    },
  ],
};

const SIGN_INS_DATA: HarnessesSignInsListResponse = {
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
      email: "team-a@example.com",
      plan: "Google AI Ultra",
      probeStatus: "ok",
      agentIds: ["agy-alpha"],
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
      email: "team-b@example.com",
      plan: "Google AI Ultra",
      probeStatus: "ok",
      agentIds: ["agy-beta"],
      limitHitsToday: 1,
    },
  ],
};

const QUOTA_DATA: HarnessesQuotaResponse = {
  harness: "antigravity",
  now: NOW,
  hold: { thresholdPercent: 5 },
  machines: [
    {
      nodeId: "node-linux",
      storeId: "default",
      displayName: "workstation-linux",
      online: true,
      quota: {
        status: "ok",
        observedAt: NOW - 60_000,
        readAt: NOW - 60_000,
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            minRemainingPercent: 56,
            holdingStarts: false,
            buckets: [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 56, usedPercent: 44, remainingFraction: 0.56, resetAt: NOW + 48 * HOUR },
              { id: "gemini-5h", name: "5-hour", window: "5h", remainingPercent: 85, usedPercent: 15, remainingFraction: 0.85, resetAt: NOW + 2 * HOUR },
            ],
          },
          {
            id: "claude-gpt",
            name: "Claude and GPT models",
            minRemainingPercent: 100,
            holdingStarts: false,
            buckets: [
              { id: "3p-weekly", name: "Weekly", window: "weekly", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
              { id: "3p-5h", name: "5-hour", window: "5h", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
            ],
          },
        ],
      },
    },
    {
      nodeId: "node-win",
      storeId: "file",
      displayName: "workstation-win",
      online: true,
      quota: {
        status: "not_reported",
        reason: "unsupported_version",
        groups: [],
      },
    },
  ],
};

function setupGateway() {
  state.gateway.request.mockImplementation(async (method: string) => {
    if (method === "harnesses.pool.get") {
      return { ok: true, payload: AGY_POOL_VIEW };
    }
    if (method === "agents.list") {
      return {
        ok: true,
        payload: {
          agents: [
            {
              id: "coder-alpha",
              name: "Coder",
              executionKind: "acp",
              harness: { id: "claude", displayName: "Claude Code", seeded: false, machine: "workstation-linux", mayChange: "anything", reach: "computer", readOnly: false, model: null, models: [], mcpServers: [] },
            },
            {
              id: "agy-alpha",
              name: "Antigravity",
              executionKind: "acp",
              harness: { id: "antigravity", displayName: "Antigravity CLI", seeded: false, machine: "workstation-linux", mayChange: "folder", reach: "folder", readOnly: false, model: null, models: [], mcpServers: [], ownSignIn: true },
            },
            {
              id: "agy-beta",
              name: "Antigravity (Beta)",
              executionKind: "acp",
              harness: { id: "antigravity", displayName: "Antigravity CLI", seeded: false, machine: "workstation-win", mayChange: "folder", reach: "folder", readOnly: false, model: null, models: [], mcpServers: [], ownSignIn: true },
            },
          ],
        },
      };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
}

function makeSource(overrides: Partial<HarnessManagerDataSource> = {}): HarnessManagerDataSource {
  return {
    getMachines: vi.fn(async () => ({ supported: true as const, data: MACHINES_DATA })),
    getMachine: vi.fn(async () => ({ supported: false as const })),
    getOverview: vi.fn(async () => ({ supported: false as const })),
    getEffectivePool: vi.fn(async () => ({ supported: false as const })),
    setMachineSeatLimit: vi.fn(async (name: string, limit: number | null) => ({ name, seatLimit: limit })),
    listSignIns: vi.fn(async () => ({ supported: true as const, data: SIGN_INS_DATA })),
    refreshSignIns: vi.fn(async () => ({ supported: true as const, data: SIGN_INS_DATA })),
    reauthSignIn: vi.fn(async (p) => ({
      ok: true as const,
      status: "started" as const,
      machine: p.machine,
      nodeId: "node-linux",
      storeId: p.storeId,
      message: `Browser opened on ${p.machine}.`,
    })),
    getQuota: vi.fn(async () => ({ supported: true as const, data: QUOTA_DATA })),
    refreshQuota: vi.fn(async () => ({ supported: true as const, data: QUOTA_DATA })),
    ...overrides,
  };
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  setupGateway();
});

afterEach(() => cleanup());

describe("Admin > Harnesses Machines tab (T-1214 PR 2)", () => {
  it("falls back cleanly with quiet notice when machines.list is not supported yet", async () => {
    const source = makeSource({
      getMachines: async () => ({ supported: false }),
      listSignIns: async () => ({ supported: false }),
      getQuota: async () => ({ supported: false }),
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findAllByText("workstation-linux");
    expect(container.querySelector("[data-machines-fallback-notice]")?.textContent).toContain("not available yet");
  });

  it("renders all machines, Limit (optional) None vs set, SSH pill, isolated coder sign-ins with quota, Sign in again, and coder links", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("team-a@example.com");

    // Machine rows & SSH pill (never Offline for unprobed SSH server).
    const linuxRow = container.querySelector('[data-machine-row="workstation-linux"]') as HTMLElement;
    expect(linuxRow.textContent).toContain("Limit (optional): 12");
    expect(linuxRow.textContent).toContain("Isolated store");
    expect(linuxRow.textContent).not.toContain("Isolated file store");
    expect(linuxRow.textContent).toContain("56% left this week");
    expect(linuxRow.textContent).toContain("85% left in 5h");
    expect(linuxRow.textContent).toContain("100% left this week");
    expect(linuxRow.textContent).not.toContain("% wk");
    expect(linuxRow.textContent).not.toContain("% 5h");
    // No limit hits today is said by saying nothing; a hit shows in the warning tone.
    expect(linuxRow.textContent).not.toContain("limit hits today");
    expect(linuxRow.textContent).toContain("Also runs:");
    expect(linuxRow.textContent).not.toContain("Endpoint coders:");
    expect(within(linuxRow).getByRole("link", { name: /Antigravity/ })).toHaveAttribute("href", "/admin/harnesses");
    expect(within(linuxRow).getByRole("link", { name: "Coder" })).toHaveAttribute("href", "/admin/harnesses");

    const winRow = container.querySelector('[data-machine-row="workstation-win"]') as HTMLElement;
    expect(winRow.textContent).toContain("Limit (optional): None");
    expect(winRow.textContent).toContain("Isolated store");
    expect(winRow.textContent).toContain("Quota not reported by this computer yet.");
    expect(winRow.textContent).not.toContain("agy 1.5.30+");
    expect(winRow.textContent).toContain("1 limit hit today");

    // Reauth visible on the coders' isolated Windows file store; no desktop app sign-in shown (D-1215).
    expect(container.querySelector('[data-signin-reauth="workstation-win:file"]')).not.toBeNull();
    expect(winRow.textContent).not.toContain("Desktop app");
    expect(winRow.textContent).not.toContain("Shared with desktop app");

    const sshRow = container.querySelector('[data-machine-row="remote-box"]') as HTMLElement;
    expect(within(sshRow).getByText("SSH")).toBeInTheDocument();
    expect(within(sshRow).queryByText("Offline")).toBeNull();
    expect(sshRow.textContent).toContain("No coding harnesses installed");

    // Clicking Sign in again calls harnesses.signIns.reauth for that exact store.
    fireEvent.click(container.querySelector('[data-signin-reauth="workstation-linux:default"]')!);
    await waitFor(() =>
      expect(source.reauthSignIn).toHaveBeenCalledWith({
        harness: "antigravity",
        machine: "workstation-linux",
        storeId: "default",
      }),
    );
  });

  it("opens SeatLimitDialog to set an optional seat ceiling or remove it back to None", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("team-b@example.com");

    // Set limit on workstation-win (currently None).
    fireEvent.click(container.querySelector('[data-machine-seat-limit-btn="workstation-win"]')!);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Optional seat limit — workstation-win");
    fireEvent.change(within(dialog).getByLabelText("Limit (optional)"), { target: { value: "8" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save limit" }));
    await waitFor(() => expect(source.setMachineSeatLimit).toHaveBeenCalledWith("workstation-win", 8));

    // Remove limit on workstation-linux (currently 12 -> null).
    fireEvent.click(container.querySelector('[data-machine-seat-limit-btn="workstation-linux"]')!);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Remove limit" }));
    await waitFor(() => expect(source.setMachineSeatLimit).toHaveBeenCalledWith("workstation-linux", null));
  });

  it("reads remaining quota as left and colours each figure by its own value", async () => {
    const now = Date.now();
    const mixedQuota: HarnessesQuotaResponse = {
      harness: "antigravity",
      now,
      hold: { thresholdPercent: 5 },
      machines: [
        {
          nodeId: "node-linux",
          storeId: "default",
          displayName: "workstation-linux",
          online: true,
          quota: {
            status: "ok",
            observedAt: now - 60_000,
            readAt: now - 60_000,
            groups: [
              {
                id: "gemini",
                name: "Gemini Models",
                minRemainingPercent: 64,
                holdingStarts: false,
                buckets: [
                  {
                    id: "gemini-weekly",
                    name: "Weekly",
                    window: "weekly",
                    remainingPercent: 88,
                    usedPercent: 12,
                    remainingFraction: 0.88,
                    resetAt: now + 72 * HOUR,
                  },
                  {
                    id: "gemini-5h",
                    name: "5-hour",
                    window: "5h",
                    remainingPercent: 64,
                    usedPercent: 36,
                    remainingFraction: 0.64,
                    resetAt: now + 2 * HOUR,
                  },
                ],
              },
              {
                id: "claude-gpt",
                name: "Claude and GPT models",
                minRemainingPercent: 0,
                holdingStarts: false,
                buckets: [
                  {
                    id: "3p-weekly",
                    name: "Weekly",
                    window: "weekly",
                    remainingPercent: 15,
                    usedPercent: 85,
                    remainingFraction: 0.15,
                    resetAt: now + 26 * HOUR,
                  },
                  {
                    id: "3p-5h",
                    name: "5-hour",
                    window: "5h",
                    remainingPercent: 0,
                    usedPercent: 100,
                    remainingFraction: 0,
                    resetAt: now + 3 * HOUR,
                  },
                ],
              },
            ],
          },
        },
      ],
    };

    const source = makeSource({
      getQuota: vi.fn(async () => ({ supported: true as const, data: mixedQuota })),
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("team-a@example.com");
    const signInEl = container.querySelector('[data-machine-signin="workstation-linux:default"]') as HTMLElement;
    expect(signInEl).not.toBeNull();

    const spans = [...signInEl.querySelectorAll("span[data-quota-tone]")];
    const spanFor = (needle: string) =>
      spans.find((el) => el.textContent?.includes(needle)) as HTMLElement | undefined;

    const geminiWk = spanFor("88% left this week");
    const gemini5h = spanFor("64% left in 5h");
    const cgWk = spanFor("15% left this week");
    const cg5h = spanFor("0% left in 5h");

    expect(geminiWk?.textContent).toBe("88% left this week");
    expect(geminiWk?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(geminiWk?.className).toContain("text-muted-foreground");
    expect(geminiWk?.className).not.toContain("text-destructive");

    expect(gemini5h?.textContent).toBe("64% left in 5h");
    expect(gemini5h?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(gemini5h?.className).not.toContain("text-destructive");

    expect(cgWk?.textContent).toMatch(/^15% left this week \(resets in .+\)$/);
    expect(cgWk?.getAttribute("data-quota-tone")).toBe("automatic");
    expect(cgWk?.className).toContain("tone-warning-fg");

    expect(cg5h?.textContent).toMatch(/^0% left in 5h \(resets in .+\)$/);
    expect(cg5h?.getAttribute("data-quota-tone")).toBe("alert");
    expect(cg5h?.className).toContain("text-destructive");
  });
});

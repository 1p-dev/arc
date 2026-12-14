/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("@/components/ModelRoutingEditor", () => ({
  ModelRoutingEditor: (props: { modelList: string[] }) => (
    <div data-testid="routing-list">{props.modelList.join(",")}</div>
  ),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";

const NOW = Date.UTC(2026, 11, 4, 2, 0, 0);

const ENDPOINT_VIEW: HarnessPoolView = {
  harness: "claude",
  scope: "harness:claude",
  transportMode: "endpoint-routed",
  poolId: "default",
  poolName: "Default Pool",
  routingProfile: "claude-code",
  profile: "claude-code",
  rule: {
    id: "harness-claude",
    enabled: true,
    when: [{ provider: "scope", value: "harness:claude" }],
    use: { models: ["anthropic/claude-opus-5-5[high]"] },
  },
  onLimit: "fallover",
  readyAccounts: [
    {
      profileId: "anthropic:work",
      provider: "anthropic",
      label: "Claude Work",
      planLabel: "Claude Max",
      phrase: "in_your_plan",
      state: "ready",
    },
    {
      profileId: "via:cliproxy:a1",
      provider: "anthropic",
      label: "Shared Claude",
      viaLabel: "CLIProxyAPI",
      planLabel: "Claude Max 20x",
      phrase: "in_your_plan",
      state: "cooling",
      restingUntil: NOW + 45 * 60_000,
      reason: "5h-limit",
    },
  ],
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
};

const ANTIGRAVITY_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: "node-pc-1",
  machines: [
    {
      nodeId: "node-pc-1",
      displayName: "host.example.com-wsl",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 2,
      staleSessions: 1,
    },
    {
      nodeId: "node-mac-2",
      displayName: "studio-macbook",
      online: false,
      signedIn: true,
      quotaState: "exhausted",
      activeSessions: 0,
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

function setupMockGateway() {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      return {
        ok: true,
        payload: params?.harness === "antigravity" ? ANTIGRAVITY_VIEW : { ...ENDPOINT_VIEW, harness: String(params?.harness ?? "claude") },
      };
    }
    if (method === "pools.list") {
      return {
        ok: true,
        payload: {
          defaultPoolId: "default",
          pools: [
            { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:work", "via:cliproxy:a1"], strategy: { kind: "inherit" }, accountCount: 2 },
            { id: "studio", name: "Studio", isDefault: false, accountOrder: ["anthropic:work"], strategy: { kind: "inherit" }, accountCount: 1 },
          ],
        },
      };
    }
    if (method === "routing.profiles.list") {
      return {
        ok: true,
        payload: {
          profiles: [
            { id: "claude-code", label: "Claude Code", harness: "claude", models: ["anthropic/claude-opus-5-5"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } },
            { id: "fast-code", label: "Fast Code", models: ["anthropic/claude-sonnet-5"], onLimit: "wait", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } },
          ],
        },
      };
    }
    if (method === "endpoints.list") {
      return {
        ok: true,
        payload: {
          endpoints: [
            { id: "openai", label: "OpenAI-compatible", wire: "openai", translate: true, scope: "completions", enabled: true, modelCount: 12, basePath: "/proxy/openai/v1", completionsPath: "/proxy/openai/v1/chat/completions", modelsPath: "/proxy/openai/v1/models" },
          ],
        },
      };
    }
    if (method === "harnesses.settings.set") return { ok: true, payload: { ok: true } };
    if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
    return { ok: true, payload: {} };
  });
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  setupMockGateway();
});

afterEach(() => cleanup());

describe("Admin Harnesses two-mode UI & LLM Endpoints tab", () => {
  it("renders Mode 1 Endpoint-routed harness with Pool picker, Routing Profile picker, read-only ready accounts preview, and zero duplicate list editors", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    // Mode groups exist cleanly.
    expect(container.querySelector('[data-harness-group="endpoint-routed"]')).not.toBeNull();
    expect(container.querySelector('[data-harness-group="machine-signed-in"]')).not.toBeNull();
    // Pool & profile selectors + Edit pool button exist.
    expect(container.querySelector("[data-harness-pool-select]")).not.toBeNull();
    expect(container.querySelector("[data-harness-profile-select]")).not.toBeNull();
    expect(container.querySelector("[data-harness-edit-pool]")).not.toBeNull();
    // Read-only ready accounts preview shows human names & tags, never raw via:cliproxy:a1 IDs.
    expect(container.textContent).toContain("Claude · via CLIProxyAPI · Claude Max 20x");
    expect(container.textContent).not.toContain("via:cliproxy:a1");
    expect(container.textContent).toContain("Cooling 45m");
    // Duplicate per-harness Add account / drag editors are gone.
    expect(screen.queryByRole("button", { name: /Add account/i })).toBeNull();
    expect(container.querySelector("[data-routing-grip]")).toBeNull();
  });

  it("renders Mode 2 Machine-signed-in Antigravity with paired Sidekick machines, quota state, active vs stale sessions, and default machine picker", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findAllByText("host.example.com-wsl");
    expect(container.querySelector('[data-harness-mode="machine-signed-in"]')).not.toBeNull();
    expect(container.querySelector("[data-harness-machines]")).not.toBeNull();
    expect(container.querySelector("[data-harness-pool-binding]")).toBeNull();
    expect(container.querySelector("[data-stale-sessions-notice]")?.textContent).toContain("1 stale session");
    const pcRow = container.querySelector('[data-harness-machine="node-pc-1"]') as HTMLElement;
    expect(within(pcRow).getByText("Online")).toBeInTheDocument();
    expect(within(pcRow).getByText("Signed in")).toBeInTheDocument();
    expect(within(pcRow).getByText("Quota healthy")).toBeInTheDocument();
    expect(pcRow.textContent).toContain("2 active sessions");
    expect(pcRow.textContent).toContain("1 stale session");

    const macRow = container.querySelector('[data-harness-machine="node-mac-2"]') as HTMLElement;
    expect(within(macRow).getByText("Offline")).toBeInTheDocument();
    expect(within(macRow).getByText("Quota exhausted")).toBeInTheDocument();
  });

  it("renders per-group quota left, Starts held, Not reported fallback, and Refresh quota button on Mode 2 machines (T-1214)", async () => {
    const now = Date.now();
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ok: true,
          payload: {
            ...ANTIGRAVITY_VIEW,
            now,
            quotaHold: { thresholdPercent: 10 },
            machines: [
              {
                nodeId: "node-pc-1",
                displayName: "Studio PC (WSL)",
                online: true,
                signedIn: true,
                quotaState: "low",
                activeSessions: 1,
                staleSessions: 0,
                quota: {
                  status: "ok",
                  readAt: now - 120_000,
                  groups: [
                    {
                      id: "gemini",
                      name: "Gemini Models",
                      minRemainingPercent: 8,
                      holdingStarts: true,
                      holdReason: "Gemini 5-hour quota is at 8%",
                      buckets: [
                        {
                          id: "gemini-5h",
                          name: "Five Hour Limit Remaining",
                          window: "5h",
                          remainingPercent: 8,
                          usedPercent: 92,
                          remainingFraction: 0.08,
                          resetAt: now + 3_600_000,
                        },
                        {
                          id: "gemini-weekly",
                          name: "Weekly Limit Remaining",
                          window: "weekly",
                          remainingPercent: 55,
                          usedPercent: 45,
                          remainingFraction: 0.55,
                          resetAt: now + 5 * 86_400_000,
                        },
                      ],
                    },
                  ],
                  startHold: { thresholdPercent: 10, heldGroups: ["Gemini Models"] },
                },
              },
              {
                nodeId: "node-old-2",
                displayName: "Old CLI Box",
                online: true,
                signedIn: true,
                quotaState: "ready",
                activeSessions: 0,
                staleSessions: 0,
                quota: { status: "not_reported", reason: "unsupported_version", groups: [] },
              },
            ],
          },
        };
      }
      if (method === "harnesses.quota.refresh") {
        return { ok: true, payload: { harness: "antigravity", now, hold: { thresholdPercent: 10 }, machines: [] } };
      }
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: [] } };
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      return { ok: true, payload: {} };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const pcRow = await waitFor(() => {
      const el = container.querySelector('[data-harness-machine="node-pc-1"]');
      if (!el) throw new Error("missing pc row");
      return el as HTMLElement;
    });
    expect(within(pcRow).getByText("Quota low")).toBeInTheDocument();
    expect(within(pcRow).getByText("Starts held")).toBeInTheDocument();
    expect(within(pcRow).getByText("8% left")).toBeInTheDocument();
    expect(within(pcRow).getByText("55% left")).toBeInTheDocument();
    expect(within(pcRow).getByText("Read 2m ago")).toBeInTheDocument();

    const oldRow = container.querySelector('[data-harness-machine="node-old-2"]') as HTMLElement;
    expect(within(oldRow).getByText("Quota: Not reported")).toBeInTheDocument();

    const refreshBtn = container.querySelector("[data-harness-quota-refresh]") as HTMLButtonElement;
    expect(refreshBtn).not.toBeDisabled();
    fireEvent.click(refreshBtn);
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("harnesses.quota.refresh", { harness: "antigravity" }),
    );
  });

  it("renders Tab 2 LLM Endpoints cleanly at /admin/harnesses?tab=endpoints", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=endpoints"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    expect(await screen.findByText("OpenAI-compatible")).toBeInTheDocument();
    expect(container.querySelector('[data-harnesses-tab="endpoints"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector("[data-endpoints-page]")).not.toBeNull();
  });

  it("opens Pool Settings modal when clicking Edit pool on an endpoint-routed harness", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    fireEvent.click(container.querySelector("[data-harness-edit-pool]")!);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    expect(screen.getByText(/Pool settings — Default Pool/)).toBeInTheDocument();
  });

  it("shows a plain-English warning notice when an endpoint-routed harness references a deleted pool ID (P3-1)", async () => {
    const deletedPoolId = "9f1d2e3a-4b5c-6d7e-8f90-123456789abc";
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            harness: String(params?.harness ?? "claude"),
            poolId: deletedPoolId,
            poolName: deletedPoolId,
            readyAccounts: [],
            list: [],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:work"], strategy: { kind: "inherit" }, accountCount: 1 },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const notice = await waitFor(() => {
      const el = container.querySelector("[data-harness-dangling-pool]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(notice.textContent).toContain("The account pool assigned to Claude Code was deleted.");
    expect(notice.textContent).toContain("will not run until you choose another pool");
    expect(container.textContent).not.toContain(deletedPoolId);
    expect(container.querySelector("[data-harness-edit-pool]")).toBeNull();
    expect(screen.getByText("Choose a pool for Claude Code")).toBeInTheDocument();
  });
});

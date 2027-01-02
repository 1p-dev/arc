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
      displayName: "workstation-1-wsl",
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
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    // Mode groups exist cleanly.
    expect(container.querySelector('[data-harness-group="endpoint-routed"]')).not.toBeNull();
    expect(container.querySelector('[data-harness-group="machine-signed-in"]')).not.toBeNull();
    // Pool & profile selectors + Manage in Accounts link exist (no Pool Settings modal button).
    expect(container.querySelector("[data-harness-pool-select]")).not.toBeNull();
    expect(container.querySelector("[data-harness-profile-select]")).not.toBeNull();
    expect(container.querySelector("[data-harness-edit-pool]")).toBeNull();
    const manageLink = container.querySelector("[data-harness-manage-pool-link]") as HTMLAnchorElement | null;
    expect(manageLink).not.toBeNull();
    expect(manageLink?.getAttribute("href")).toBe("/admin/accounts?pool=default");
    // Read-only ready accounts preview shows human names & tags, never raw via:cliproxy:a1 IDs.
    expect(container.textContent).toContain("Claude · via CLIProxyAPI · Claude Max 20x");
    expect(container.textContent).not.toContain("via:cliproxy:a1");
    expect(container.textContent).toContain("Cooling 45m");
    // Duplicate per-harness Add account / drag editors are gone.
    expect(screen.queryByRole("button", { name: /Add account/i })).toBeNull();
    expect(container.querySelector("[data-routing-grip]")).toBeNull();
  });

  it("renders Mode 2 Machine-signed-in Antigravity with paired Sidekick machines, quota state, active vs stale sessions, and no default machine picker", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findAllByText("workstation-1-wsl");
    expect(container.querySelector('[data-harness-mode="machine-signed-in"]')).not.toBeNull();
    expect(container.querySelector("[data-harness-machines]")).not.toBeNull();
    expect(container.querySelector("[data-harness-default-machine-row]")).toBeNull();
    expect(container.querySelector("[data-harness-pool-binding]")).toBeNull();
    expect(container.querySelector("[data-stale-sessions-notice]")?.textContent).toContain("1 stale session");
    const pcRow = container.querySelector('[data-harness-machine="node-pc-1"]') as HTMLElement;
    expect(within(pcRow).getByText("Online")).toBeInTheDocument();
    expect(within(pcRow).getByText("Signed in")).toBeInTheDocument();
    expect(within(pcRow).getByText("Quota healthy")).toBeInTheDocument();
    expect(pcRow.textContent).toContain("2 running");
    expect(pcRow.textContent).not.toContain("active session");
    expect(pcRow.textContent).toContain("1 stale session");

    // An offline computer with nothing running folds away, and opens in place.
    expect(container.querySelector('[data-harness-machine="node-mac-2"]')).toBeNull();
    const fold = container.querySelector("[data-harness-machines-folded]") as HTMLElement;
    const toggle = within(fold).getByRole("button", { name: /1 offline computer/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(fold).getByRole("link", { name: "Remove in Devices" })).toHaveAttribute("href", "/admin/devices");
    fireEvent.click(toggle);
    const macRow = container.querySelector('[data-harness-machine="node-mac-2"]') as HTMLElement;
    expect(macRow).not.toBeNull();
    expect(within(macRow).getByText("Signed in")).toBeInTheDocument();
    expect(within(macRow).getByText("Quota exhausted")).toBeInTheDocument();
  });

  it("shows Antigravity's Reporting to Google off by default, with its flag, and turns it on for that harness", async () => {
    const settings: NonNullable<HarnessPoolView["settings"]> = {
      maker: "Google",
      reporting: {
        on: false,
        source: "default",
        switches: "--disable-telemetry",
        alsoStops: "Stops nothing else.",
        sources: ["https://antigravity.google/docs/settings"],
      },
    };
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get" && params?.harness === "antigravity") {
        return { ok: true, payload: { ...ANTIGRAVITY_VIEW, settings } };
      }
      if (method === "harnesses.settings.set") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });
    render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const row = (await screen.findByRole("heading", { name: "Reporting to Google" })).closest("section") as HTMLElement;
    expect(within(row).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(row.textContent).toContain("--disable-telemetry");
    expect(row.textContent).toContain("Off by default.");
    fireEvent.click(within(row).getByRole("switch"));
    await waitFor(() =>
      expect(state.gateway.request.mock.calls.filter(([method]) => method === "harnesses.settings.set")[0]?.[1]).toEqual({
        harness: "antigravity",
        setting: "reporting",
        value: "on",
      }),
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

  it("links to the pool's tab in Accounts instead of opening a Pool Settings modal", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    expect(container.querySelector("[data-harness-edit-pool]")).toBeNull();
    const manageLink = screen.getByRole("link", { name: "Manage in Accounts" });
    expect(manageLink).toHaveAttribute("href", "/admin/accounts?pool=default");
  });

  it("creates a new pool via CreatePoolDialog from the pool picker and binds the harness to it", async () => {
    const createdPool = {
      id: "studio",
      name: "Studio",
      isDefault: false,
      accountOrder: [] as string[],
      strategy: { kind: "inherit" as const },
      accountCount: 0,
    };
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const baseImpl = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "pools.create") {
        return { ok: true, payload: { pool: createdPool } };
      }
      if (method === "harnesses.settings.set") {
        return { ok: true, payload: { ok: true } };
      }
      return baseImpl(method, params);
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    fireEvent.click(container.querySelector("[data-harness-pool-select]")!);
    const createBtn = await waitFor(() => {
      const el = document.querySelector("[data-pool-create]") as HTMLButtonElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(createBtn);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("data-new-pool-dialog")).not.toBeNull();
    const input = dialog.querySelector("[data-new-pool-name-input]") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Studio" } });
    fireEvent.click(dialog.querySelector("[data-new-pool-submit]")!);

    await waitFor(() => {
      expect(calls.find((c) => c.method === "pools.create")?.params).toEqual({ name: "Studio" });
      expect(calls.find((c) => c.method === "harnesses.settings.set")?.params).toEqual({
        harness: "claude",
        poolId: "studio",
      });
    });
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
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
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

  it("says the account pools could not be read, not that the pool was deleted, when the pool store is unavailable", async () => {
    const namedPoolId = "pool-studio-example-1";
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            harness: String(params?.harness ?? "claude"),
            poolId: namedPoolId,
            poolName: namedPoolId,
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
            storeUnavailable: true,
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
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const notice = await waitFor(() => {
      const el = container.querySelector("[data-harness-pools-unavailable]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(notice.textContent).toContain("couldn’t be read");
    expect(container.querySelector("[data-harness-dangling-pool]")).toBeNull();
    expect(container.textContent).not.toMatch(/was deleted|Assigned pool deleted|no longer exists/i);
    expect(container.textContent).not.toContain(namedPoolId);
    expect(container.querySelector("[data-harness-pool-select]")).toBeNull();
    expect(container.querySelector("[data-harness-pool-unavailable-value]")?.textContent).toContain("Pool not loaded");
    const manageLink = container.querySelector("[data-harness-manage-pool-link]") as HTMLAnchorElement | null;
    expect(manageLink?.getAttribute("href")).toBe("/admin/accounts");
  });

  it("keeps a named pool's accounts visible without naming Default Pool or leaking the raw pool id while pools.list is loading", async () => {
    const namedPoolId = "pool-studio-example-1";
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            harness: String(params?.harness ?? "claude"),
            poolId: namedPoolId,
            poolName: "Studio Pool",
          },
        };
      }
      if (method === "pools.list") {
        return await new Promise(() => {});
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    expect(container.querySelector("[data-harness-pool-unavailable-value]")?.textContent).toContain("Pool not loaded");
    expect(container.querySelector("[data-harness-pool-select]")).toBeNull();
    expect(container.querySelector("[data-harness-ready-accounts] h3")?.textContent).toBe("Accounts in this pool");
    expect(container.querySelector("[data-harness-ready-accounts] ul")?.getAttribute("aria-label")).toBe("Accounts in this pool");
    expect(container.textContent).not.toContain("Default Pool");
    expect(container.textContent).not.toContain(namedPoolId);
    expect(container.querySelector("[data-harness-dangling-pool]")).toBeNull();
    expect(container.querySelector("[data-harness-pools-unavailable]")).toBeNull();
  });

  it("keeps a named pool's accounts visible without naming Default Pool or leaking the raw pool id when pools.list fails", async () => {
    const namedPoolId = "pool-studio-example-1";
    let poolsCalls = 0;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            harness: String(params?.harness ?? "claude"),
            poolId: namedPoolId,
            poolName: "Studio Pool",
          },
        };
      }
      if (method === "pools.list") {
        poolsCalls += 1;
        return { ok: false, error: { code: "UNAVAILABLE", message: "pool store read failed" } };
      }
      if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Claude Work");
    await waitFor(() => expect(poolsCalls).toBeGreaterThan(0));
    await waitFor(() => {
      expect(container.querySelector("[data-harness-pool-unavailable-value]")?.textContent).toContain("Pool not loaded");
    });
    expect(container.querySelector("[data-harness-pool-select]")).toBeNull();
    expect(container.querySelector("[data-harness-ready-accounts] h3")?.textContent).toBe("Accounts in this pool");
    expect(container.querySelector("[data-harness-ready-accounts] ul")?.getAttribute("aria-label")).toBe("Accounts in this pool");
    expect(container.textContent).not.toContain("Default Pool");
    expect(container.textContent).not.toContain(namedPoolId);
    expect(container.querySelector("[data-harness-dangling-pool]")).toBeNull();
    expect(container.querySelector("[data-harness-pools-unavailable]")).toBeNull();
  });

  it("keeps a harness bound to Default Pool unchanged while pools.list is loading or fails", async () => {
    for (const mode of ["loading", "failed"] as const) {
      cleanup();
      forgetHarnessPools();
      let poolsCalls = 0;
      state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "harnesses.pool.get") {
          return { ok: true, payload: { ...ENDPOINT_VIEW, harness: String(params?.harness ?? "claude") } };
        }
        if (method === "pools.list") {
          poolsCalls += 1;
          if (mode === "loading") return await new Promise(() => {});
          return { ok: false, error: { code: "UNAVAILABLE", message: "pool store read failed" } };
        }
        if (method === "routing.profiles.list") return { ok: true, payload: { profiles: [] } };
        if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
        return { ok: true, payload: {} };
      });

      const { container } = render(
        <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
          <AdminHarnesses />
        </MemoryRouter>,
      );

      await screen.findByText("Claude Work");
      if (mode === "failed") {
        await waitFor(() => expect(poolsCalls).toBeGreaterThan(0));
      }
      expect(container.querySelector("[data-harness-pool-select]")?.textContent).toContain("Default Pool");
      expect(container.querySelector("[data-harness-pool-unavailable-value]")).toBeNull();
      expect(container.querySelector("[data-harness-ready-accounts] h3")?.textContent).toBe("Accounts in Default Pool");
      expect(container.querySelector("[data-harness-ready-accounts] ul")?.getAttribute("aria-label")).toBe("Accounts in Default Pool");
    }
  });

  const renderAntigravity = (quotaHold: HarnessPoolView["quotaHold"]) => {
    const view = { ...ANTIGRAVITY_VIEW, quotaHold };
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get" && params?.harness === "antigravity") return { ok: true, payload: view };
      if (method === "harnesses.settings.set") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });
    return render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );
  };
  const quotaHoldSets = () =>
    state.gateway.request.mock.calls.filter(([method]) => method === "harnesses.settings.set").map(([, params]) => params);

  it("shows Antigravity's quota hold on the default, and saves a typed hold on Enter", async () => {
    renderAntigravity({ thresholdPercent: 3, defaultPercent: 3 });
    const row = (await screen.findByRole("heading", { name: "Quota hold" })).closest("section") as HTMLElement;
    expect(row.textContent).toContain("New coders wait when this much of the quota is left. 0 uses it all.");
    const box = within(row).getByRole("spinbutton", { name: "Quota hold" });
    expect(box).toHaveValue(3);
    expect(within(row).getByText("Default")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /Use default/ })).toBeNull();

    fireEvent.change(box, { target: { value: "0" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(quotaHoldSets()).toEqual([{ harness: "antigravity", quotaHoldPercent: 0 }]));
  });

  it("offers the gateway's default once a hold is chosen, and clears the hold with null", async () => {
    renderAntigravity({ thresholdPercent: 0, defaultPercent: 7, chosen: true });
    const back = await screen.findByRole("button", { name: "Use default (7%)" });
    fireEvent.click(back);
    await waitFor(() => expect(quotaHoldSets()).toEqual([{ harness: "antigravity", quotaHoldPercent: null }]));
  });

  it("falls back to a 3% default when the gateway doesn't send one", async () => {
    renderAntigravity({ thresholdPercent: 20, chosen: true });
    expect(await screen.findByRole("button", { name: "Use default (3%)" })).toBeInTheDocument();
  });

  it("refuses a hold outside 0 to 50 without writing it, and puts back what the runtime holds", async () => {
    renderAntigravity({ thresholdPercent: 3, defaultPercent: 3 });
    const box = await screen.findByRole("spinbutton", { name: "Quota hold" });
    fireEvent.change(box, { target: { value: "75" } });
    fireEvent.blur(box);
    expect(state.toast.error).toHaveBeenCalledWith("The quota hold is a whole number from 0 to 50.");
    expect(box).toHaveValue(3);
    expect(quotaHoldSets()).toEqual([]);
  });

  it("shows Pool unavailable and no accounts on the harness page when harnesses.pool.get sets poolUnreadable", async () => {
    const base = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get" && params?.harness === "claude") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            storedSettings: { state: "ok" },
            poolId: undefined,
            poolName: undefined,
            poolUnreadable: true,
            readyAccounts: [],
            list: [],
          },
        };
      }
      return base(method, params);
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const unavailable = await waitFor(() => {
      const el = container.querySelector("[data-harness-pool-unavailable-value]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(unavailable.textContent).toBe("Pool unavailable");
    expect(container.querySelector("[data-harness-pool-select]")).toBeNull();
    expect(container.querySelector("[data-harness-preview-account]")).toBeNull();
    expect(container.querySelector("[data-harness-manage-pool-link]")?.getAttribute("href")).toBe("/admin/accounts");
    expect(container.querySelector("[data-harness-ready-accounts]")?.textContent).toBe("Pool unavailable");
    expect(container.textContent).not.toContain("Default Pool");
  });

  it("prefers the pool-store unavailable notice and words when both storeUnavailable and poolUnreadable are set", async () => {
    const base = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get" && params?.harness === "claude") {
        return {
          ok: true,
          payload: {
            ...ENDPOINT_VIEW,
            storedSettings: { state: "ok" },
            poolId: undefined,
            poolName: undefined,
            poolUnreadable: true,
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
            pools: [],
            storeUnavailable: true,
          },
        };
      }
      return base(method, params);
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    const unavailableNotice = await waitFor(() => {
      const el = container.querySelector("[data-harness-pools-unavailable]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(unavailableNotice.textContent).toContain("The account pools couldn\u2019t be read");
    expect(container.querySelector("[data-harness-pool-unavailable-value]")?.textContent).toBe("Pool not loaded");
    expect(container.querySelector("[data-harness-pool-select]")).toBeNull();
    expect(container.querySelector("[data-harness-ready-accounts] h3")?.textContent).toBe("Account pools unavailable");
    expect(container.querySelector("[data-harness-ready-accounts]")?.textContent).toContain("Account pools couldn\u2019t be read");
    expect(container.querySelector("[data-harness-manage-pool-link]")?.getAttribute("href")).toBe("/admin/accounts");
    expect(container.querySelector("[data-harness-dangling-pool]")).toBeNull();
    expect(container.textContent).not.toContain("Default Pool");
  });

  it("shows no quota hold on an endpoint-routed harness", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/harnesses/claude"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );
    await screen.findByText("Claude Work");
    expect(screen.queryByRole("heading", { name: "Quota hold" })).toBeNull();
    expect(document.querySelector("[data-harness-quota-hold-row]")).toBeNull();
  });

  it("shows provider switched off notice, 0 ready of 1, and red badge when a harness's provider is switched off", async () => {
    const offView: HarnessPoolView = {
      ...ENDPOINT_VIEW,
      harness: "codex",
      scope: "harness:codex",
      poolId: "codex-pool",
      poolName: "Codex Pool",
      routingProfile: "codex",
      profile: "codex",
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "provider-switched-off",
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") return { ok: true, payload: offView };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              { id: "codex-pool", name: "Codex Pool", isDefault: false, accountOrder: ["openai-codex:work"], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 0 },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") {
        return { ok: true, payload: { profiles: [{ id: "codex", label: "Codex", models: ["openai-codex/gpt-6"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } }] } };
      }
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/codex"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Work ChatGPT");
    expect(container.querySelector('[data-testid="harness-pool-header"]')?.textContent).toContain("0 ready of 1");
    const notice = container.querySelector("[data-harness-provider-switched-off-notice]") as HTMLElement | null;
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(
      "ChatGPT is switched off, so requests to it are refused. Switch it on in Accounts & Pools.",
    );
    const link = within(notice!).getByRole("link", { name: "Accounts & Pools" });
    expect(link).toHaveAttribute("href", "/admin/accounts?pool=codex-pool");
    expect(container.querySelector('[data-provider-switched-off="openai-codex:work"]')?.textContent).toContain(
      "Provider switched off",
    );
    expect(container.textContent).toContain("In your plan");
  });

  it("counts a mixed pool on the harness's own accounts, with no top warning while one is ready or resting", async () => {
    // Mixed pool: Codex's own provider off beside a ready Claude sign-in -> 0 ready of 1, warning on top, box says 0 ready, both rows stay.
    forgetHarnessPools();
    const codexOwnOffOtherReadyView: HarnessPoolView = {
      ...ENDPOINT_VIEW,
      harness: "codex",
      scope: "harness:codex",
      poolId: "shared-pool",
      poolName: "Shared Pool",
      poolHasOwnAccounts: true,
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "provider-switched-off",
          served: true,
        },
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          planLabel: "Claude Max",
          phrase: "in_your_plan",
          state: "ready",
          served: false,
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") return { ok: true, payload: codexOwnOffOtherReadyView };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              { id: "shared-pool", name: "Shared Pool", isDefault: false, accountOrder: ["openai-codex:work", "anthropic:work"], strategy: { kind: "inherit" }, accountCount: 2, readyCount: 1 },
              { id: "other-pool", name: "Other Pool", isDefault: false, accountOrder: ["openai:a", "openai:b", "openai:c"], strategy: { kind: "inherit" }, accountCount: 3, readyCount: 3 },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") {
        return { ok: true, payload: { profiles: [{ id: "codex", label: "Codex", models: ["openai-codex/gpt-6"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } }] } };
      }
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const ownOff = render(
      <MemoryRouter initialEntries={["/admin/harnesses/codex"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Work Claude");
    expect(ownOff.container.querySelector('[data-testid="harness-pool-header"]')?.textContent).toContain("0 ready of 1");
    const trigger = ownOff.container.querySelector("[data-harness-pool-select]") as HTMLButtonElement | null;
    expect(trigger?.textContent).toContain("0 ready");
    expect(trigger?.textContent).not.toContain("1 ready");
    fireEvent.click(trigger!);
    expect((await screen.findByRole("option", { name: /Shared Pool/ })).textContent).toContain("None ready");
    expect(screen.getByRole("option", { name: /Other Pool/ }).textContent).toContain("3 ready");
    const notice = ownOff.container.querySelector("[data-harness-provider-switched-off-notice]") as HTMLElement | null;
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("ChatGPT is switched off");
    expect(ownOff.container.querySelector('[data-provider-switched-off="openai-codex:work"]')?.textContent).toContain(
      "Provider switched off",
    );
    expect(ownOff.container.querySelector('[data-harness-preview-account="anthropic:work"]')).not.toBeNull();
    ownOff.unmount();

    // Mixed pool: 1 ready own account + 1 off own account (e.g. via switched-off router) -> 1 ready of 2, NO warning notice on top, only row 2 marked.
    forgetHarnessPools();
    const mixedOwnOffView: HarnessPoolView = {
      ...ENDPOINT_VIEW,
      harness: "codex",
      scope: "harness:codex",
      poolId: "codex-pool",
      poolName: "Codex Pool",
      poolHasOwnAccounts: true,
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "ready",
          served: true,
        },
        {
          profileId: "openai-codex:via:cliproxy:a1",
          provider: "openai-codex",
          label: "Router ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "provider-switched-off",
          switchedOffProvider: "cliproxy",
          served: true,
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") return { ok: true, payload: mixedOwnOffView };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              { id: "codex-pool", name: "Codex Pool", isDefault: false, accountOrder: ["openai-codex:work", "openai-codex:via:cliproxy:a1"], strategy: { kind: "inherit" }, accountCount: 2, readyCount: 1 },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") {
        return { ok: true, payload: { profiles: [{ id: "codex", label: "Codex", models: ["openai-codex/gpt-6"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } }] } };
      }
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const oneOff = render(
      <MemoryRouter initialEntries={["/admin/harnesses/codex"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Router ChatGPT");
    expect(oneOff.container.querySelector('[data-testid="harness-pool-header"]')?.textContent).toContain("1 ready of 2");
    expect(oneOff.container.querySelector("[data-harness-provider-switched-off-notice]")).toBeNull();
    expect(oneOff.container.querySelector('[data-provider-switched-off="openai-codex:via:cliproxy:a1"]')?.textContent).toContain(
      "Provider switched off",
    );
    oneOff.unmount();

    // Own accounts all resting (cooling) beside another provider's switched-off account: reads as cooling and must not name the other provider.
    forgetHarnessPools();
    const restingOwnOtherOffView: HarnessPoolView = {
      ...ENDPOINT_VIEW,
      harness: "codex",
      scope: "harness:codex",
      poolId: "shared-pool",
      poolName: "Shared Pool",
      poolHasOwnAccounts: true,
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "cooling",
          restingUntil: ENDPOINT_VIEW.now + 2 * 60 * 60 * 1000,
          reason: "5h-limit",
          served: true,
        },
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          planLabel: "Claude Max",
          phrase: "in_your_plan",
          state: "provider-switched-off",
          served: false,
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") return { ok: true, payload: restingOwnOtherOffView };
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            pools: [
              { id: "shared-pool", name: "Shared Pool", isDefault: false, accountOrder: ["openai-codex:work", "anthropic:work"], strategy: { kind: "inherit" }, accountCount: 2, readyCount: 1 },
            ],
          },
        };
      }
      if (method === "routing.profiles.list") {
        return { ok: true, payload: { profiles: [{ id: "codex", label: "Codex", models: ["openai-codex/gpt-6"], onLimit: "fallover", usedBy: { harnessAgents: [], agents: [], rules: [], default: false } }] } };
      }
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      return { ok: true, payload: {} };
    });

    const resting = render(
      <MemoryRouter initialEntries={["/admin/harnesses/codex"]}>
        <AdminHarnesses />
      </MemoryRouter>,
    );

    await screen.findByText("Work Claude");
    expect(resting.container.querySelector('[data-testid="harness-pool-header"]')?.textContent).toContain(
      "0 ready, 1 cooling of 1",
    );
    expect(resting.container.querySelector("[data-harness-provider-switched-off-notice]")).toBeNull();
    expect(resting.container.textContent).not.toContain("Claude is switched off");
    expect(resting.container.querySelector("[data-harness-pool-select]")?.textContent).toContain("0 ready");
    expect(resting.container.querySelector('[data-harness-preview-account="openai-codex:work"]')).not.toBeNull();
    expect(resting.container.querySelector('[data-harness-preview-account="anthropic:work"]')).not.toBeNull();
    resting.unmount();
  });
});

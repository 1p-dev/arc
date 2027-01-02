/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import { NO_POOL_CONTEXT, type PoolContext } from "@/gateway/poolContext";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    chat: null as null | Record<string, unknown>,
    agents: [] as Array<{ id: string; executionKind?: string; harness?: { id: string } }>,
    selectPool: vi.fn(async () => true),
    holdSendUntil: vi.fn(),
    /** What the runtime says when a pick is about to be saved; null: what the page shows. */
    poolNow: null as unknown,
    toast: { success: vi.fn(), error: vi.fn() },
    harnessView: { poolId: "g1", poolName: "G1", transportMode: "custom-endpoint" } as Record<string, unknown> | null,
    harnessError: null as string | null,
    /** A harness whose view differs from `harnessView`. */
    viewOf: {} as Record<string, Record<string, unknown> | null>,
    settingsAreas: [{ id: "chat", sections: [{ id: "account-pool" }] }] as Array<{ id: string; sections: Array<{ id: string }> }>,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
  useFeatures: () => null,
}));
vi.mock("@/gateway/harnessPool", async (original) => ({
  ...(await original<typeof import("@/gateway/harnessPool")>()),
  useHarnessPool: (harness: string) => ({
    view: harness in state.viewOf ? state.viewOf[harness] : state.harnessView,
    error: state.harnessError,
  }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => state.chat }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/chat-settings/useChatSettingsRoute", () => ({
  useChatSettingsRoute: () => ({
    areas: state.settingsAreas,
    available: true,
    linkTo: (address: string) => `/chat?settings=${address}`,
    linkState: {},
  }),
}));

import { ChatPoolChip } from "@/components/pools/ChatPoolChip";
import { HarnessPoolChip } from "@/components/pools/HarnessPoolChip";
import { usePoolPick } from "@/components/pools/usePoolPick";
import { clearEffectiveHarnessPoolCache } from "@/gateway/harnessManager";
import { noteChatPoolMayHaveChanged, noteChatPoolWritten } from "@/gateway/chatPoolChanges";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";

// The pools of mai, by name. The project, Example Org, allows only the Default Pool.
const POOLS: AccountPool[] = [
  { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a:1"], strategy: { kind: "inherit" }, accountCount: 19, readyCount: 19, payerSummary: "Default Pool (instance default accounts)" },
  { id: "g1", name: "G1", isDefault: false, accountOrder: ["anthropic:g1"], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 1, payerSummary: "G1 (g1)" },
  { id: "claude-code", name: "Claude Code", isDefault: false, accountOrder: ["x:1"], strategy: { kind: "inherit" }, accountCount: 5, readyCount: 5, payerSummary: "Claude Code (claude-code)" },
];
const POLICY = {
  projectId: "p1",
  projectName: "Example Org",
  defaultPoolId: null,
  allowedPools: [],
  effectiveAllowedPools: ["default"],
};

const DEFAULT_CONTEXT: PoolContext = {
  activePool: {
    id: "default",
    name: "Default Pool",
    source: "default",
    exists: true,
    payerSummary: "Default Pool (instance default accounts)",
    inheritedFallback: null,
  },
  sessionPool: null,
  projectPoolPolicy: POLICY,
};
const G1_CONTEXT: PoolContext = {
  activePool: {
    id: "g1",
    name: "G1",
    source: "session_explicit",
    exists: true,
    payerSummary: "G1 (g1)",
    inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
  },
  sessionPool: { poolId: "g1", assignedBy: "operator", coversChildren: true },
  projectPoolPolicy: POLICY,
};

const PROJECT_SETTINGS_UNREAD =
  "This chat's project settings couldn't be read, so its account pool wasn't changed. Reload the page and try again. If that doesn't help, move the chat to another project.";

function setChat(poolContext: PoolContext, poolDraft: { poolId: string; coversChildren: boolean } | null = null) {
  // A new chat is filed under the project its route was asked for.
  const blankChatProjectId = poolContext.projectPoolPolicy?.projectId;
  state.chat = {
    poolContext,
    poolDraft,
    blankChatProjectId,
    selectPool: state.selectPool,
    holdSendUntil: state.holdSendUntil,
  };
}

function renderChip(sessionKey: string | null = "agent:main:aa:1") {
  return render(
    <MemoryRouter>
      <ChatPoolChip sessionKey={sessionKey} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  clearEffectiveHarnessPoolCache();
  state.agents = [];
  state.viewOf = {};
  state.harnessError = null;
  state.selectPool.mockClear();
  state.holdSendUntil.mockClear();
  state.toast.error.mockClear();
  state.request.mockReset();
  state.settingsAreas = [{ id: "chat", sections: [{ id: "account-pool" }] }];
  state.request.mockImplementation(async (method: string) =>
    method === "pools.list"
      ? { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }
      : method === "routing.test"
        ? { ok: true, payload: state.poolNow ?? state.chat?.poolContext }
        : { ok: false, error: { message: `unknown method: ${method}` } },
  );
  state.poolNow = null;
  setChat(DEFAULT_CONTEXT);
});
afterEach(cleanup);

async function trigger(container: HTMLElement) {
  await waitFor(() => expect(container.querySelector("[data-composer-pool-trigger]")).toBeTruthy());
  return container.querySelector<HTMLButtonElement>("[data-composer-pool-trigger]")!;
}

describe("the composer's account pool chip", () => {
  it("is icon-only and quiet while no chat, agent or project pool is set, with the name in its accessible label and tooltip", async () => {
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")).toBeNull();
    expect(chip.querySelector("[data-composer-pool-tag]")).toBeNull();
    expect(chip.getAttribute("data-pool-name")).toBe("Default");
    expect(chip.getAttribute("data-pool-quiet")).toBe("true");
    expect(chip).toHaveAccessibleName("Account pool: Default");
    // Only screen-reader text lives inside the icon button; no visible text span.
    const visibleSpans = Array.from(chip.querySelectorAll("span")).filter(
      (span) => !span.classList.contains("sr-only") && span.getAttribute("aria-hidden") !== "true",
    );
    expect(visibleSpans).toEqual([]);

    fireEvent.focus(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Account pool: Default Pool");
    expect(tooltip.textContent).toContain("Default Pool is in force");
  });

  it("stays muted when the project allows only the Default Pool", async () => {
    setChat({ ...DEFAULT_CONTEXT, activePool: { ...DEFAULT_CONTEXT.activePool!, source: "project" } });
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.getAttribute("data-pool-quiet")).toBe("true");
    expect(chip.className).toContain("text-muted-foreground");
    expect(chip).toHaveAccessibleName("Account pool: Default");
  });

  it("stays icon-only and full strength once a pool is set on the chat, with the pool name in its tooltip", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")).toBeNull();
    expect(chip.querySelector("[data-composer-pool-tag]")).toBeNull();
    expect(chip.getAttribute("data-pool-name")).toBe("G1");
    expect(chip.getAttribute("data-pool-quiet")).toBeNull();
    expect(chip).toHaveAccessibleName("Account pool: G1, Chat");

    fireEvent.focus(chip);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Account pool: G1");
    expect(tooltip.textContent).toContain("G1 is in force: set on this chat.");
  });

  it("reflects a pool picked before the first message on the icon trigger", async () => {
    setChat(DEFAULT_CONTEXT, { poolId: "g1", coversChildren: true });
    const { container } = renderChip(null);
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")).toBeNull();
    expect(chip.getAttribute("data-pool-name")).toBe("G1");
    expect(chip.getAttribute("data-pool-quiet")).toBeNull();
    expect(chip).toHaveAccessibleName("Account pool: G1, Chat");
  });

  it("is hidden when only one pool exists, unless the chat points at a deleted pool", async () => {
    state.request.mockImplementation(async (method: string) =>
      method === "pools.list"
        ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } }
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );
    const single = renderChip();
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("pools.list", {}));
    expect(single.container.querySelector("[data-composer-pool-trigger]")).toBeNull();
    cleanup();

    setChat({
      ...DEFAULT_CONTEXT,
      activePool: {
        id: "gone",
        name: "gone",
        source: "session_explicit",
        exists: false,
        payerSummary: null,
        inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
      },
      sessionPool: { poolId: "gone", assignedBy: "operator", coversChildren: true },
    });
    const dangling = renderChip();
    const chip = await trigger(dangling.container);
    expect(chip).toHaveAccessibleName("Account pool: gone, Deleted");
  });

  it("stays visible with warning tone and Unavailable tooltip when the pool store is unreadable (case A with one pool, and case B with failed pool list)", async () => {
    // Case A: one pool returned (Default Pool), exists: true, storeUnavailableFenced: true.
    state.request.mockImplementation(async (method: string) =>
      method === "pools.list"
        ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } }
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );
    setChat({
      ...DEFAULT_CONTEXT,
      activePool: {
        id: "default",
        name: "Default Pool",
        source: "default",
        exists: true,
        storeUnavailableFenced: true,
        payerSummary: null,
        inheritedFallback: null,
      },
    });
    const viewA = renderChip();
    const chipA = await trigger(viewA.container);
    expect(chipA).toHaveAccessibleName("Account pool: Account pools, Unavailable");
    expect(chipA.getAttribute("data-pool-quiet")).toBeNull();
    expect(chipA.className).toContain("--tone-warning");
    fireEvent.focus(chipA);
    const tooltipA = await screen.findByRole("tooltip");
    expect(tooltipA.textContent).toContain("Account pools: unavailable");
    expect(tooltipA.textContent).not.toContain("Account pool: Default Pool");
    expect(tooltipA.textContent).toContain(
      "The account pool settings couldn't be read, so this chat can't use your connected accounts until that's fixed. Accounts that need no sign-in still work.",
    );
    cleanup();

    // Case B: pools.list fails (supported: false), activePool has __unreadable__.
    state.request.mockImplementation(async () => ({ ok: false, error: { message: "pool store locked" } }));
    setChat({
      ...DEFAULT_CONTEXT,
      activePool: {
        id: "__unreadable__",
        name: "__unreadable__",
        source: "default",
        exists: false,
        payerSummary: null,
        inheritedFallback: null,
      },
    });
    const viewB = renderChip();
    const chipB = await trigger(viewB.container);
    expect(chipB).toHaveAccessibleName("Account pool: Account pools, Unavailable");
    expect(chipB.className).toContain("--tone-warning");
    fireEvent.focus(chipB);
    const tooltipB = await screen.findByRole("tooltip");
    expect(tooltipB.textContent).toContain("Account pools: unavailable");
    expect(tooltipB.textContent).toContain(
      "The account pool settings couldn't be read, so this chat is paused until that's fixed.",
    );
  });

  it("hides HarnessPoolChip with one pool and renders icon-only with two or more pools", async () => {
    state.request.mockImplementation(async (method: string) =>
      method === "pools.list"
        ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } }
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );
    const single = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude-code" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("pools.list", {}));
    expect(single.container.querySelector("[data-composer-pool-trigger]")).toBeNull();
    cleanup();

    state.request.mockImplementation(async (method: string) =>
      method === "pools.list"
        ? { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );
    const multi = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude-code" />
      </MemoryRouter>,
    );
    const link = await trigger(multi.container);
    expect(link.querySelector("[data-composer-pool-label]")).toBeNull();
    expect(link.getAttribute("data-pool-name")).toBe("G1");
    expect(link).toHaveAccessibleName("Account pool: G1");
  });

  it("shows HarnessPoolChip effective pool from harnesses.pool.effective across project, coder, session, and harness fallback", async () => {
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      }
      if (method === "harnesses.pool.effective") {
        if (params?.sessionKey === "agent:coder:acp:proj") {
          return {
            ok: true,
            payload: {
              sessionKey: "agent:coder:acp:proj",
              harness: "claude",
              projectId: "proj-alpha",
              source: "project",
              poolId: "claude-code",
              poolName: "Claude Code",
              unreadable: false,
            },
          };
        }
        if (params?.sessionKey === "agent:coder:acp:agent") {
          return {
            ok: true,
            payload: {
              sessionKey: "agent:coder:acp:agent",
              harness: "claude",
              projectId: null,
              source: "agent",
              poolId: "g1",
              poolName: "G1",
              unreadable: false,
            },
          };
        }
        if (params?.sessionKey === "agent:coder:acp:session") {
          return {
            ok: true,
            payload: {
              sessionKey: "agent:coder:acp:session",
              harness: "claude",
              projectId: null,
              source: "session",
              poolId: "g1",
              poolName: "G1",
              unreadable: false,
            },
          };
        }
        return {
          ok: true,
          payload: {
            sessionKey: String(params?.sessionKey ?? ""),
            harness: "claude",
            projectId: null,
            source: "harness",
            poolId: "default",
            poolName: "Default Pool",
            unreadable: false,
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const projectView = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:proj" />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(projectView.container.querySelector('[data-pool-source="project"]')).toBeTruthy(),
    );
    const projLink = projectView.container.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
    expect(projLink.getAttribute("data-pool-name")).toBe("Claude Code");
    expect(projLink.getAttribute("data-pool-quiet")).toBeNull();
    expect(projLink).toHaveAccessibleName("Account pool: Claude Code, Project");
    fireEvent.focus(projLink);
    const projTooltip = await screen.findByRole("tooltip");
    expect(projTooltip.textContent).toContain("Pays with: Claude Code · from this project");
    expect(projTooltip.textContent).toContain("set by this chat's project");
    cleanup();

    const agentView = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:agent" />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(agentView.container.querySelector('[data-pool-source="agent"]')).toBeTruthy(),
    );
    const agentLink = agentView.container.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
    expect(agentLink).toHaveAccessibleName("Account pool: G1, Coder");
    fireEvent.focus(agentLink);
    const agentTooltip = await screen.findByRole("tooltip");
    expect(agentTooltip.textContent).toContain("Pays with: G1 · from this coder");
    expect(agentTooltip.textContent).toContain("set on this coder");
    cleanup();

    const sessionView = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:session" />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(sessionView.container.querySelector('[data-pool-source="session"]')).toBeTruthy(),
    );
    const sessionLink = sessionView.container.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
    expect(sessionLink).toHaveAccessibleName("Account pool: G1, Chat");
    cleanup();

    const harnessView = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:fallback" />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(harnessView.container.querySelector('[data-pool-source="harness"]')).toBeTruthy(),
    );
    const fallbackLink = harnessView.container.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
    expect(fallbackLink.getAttribute("data-pool-quiet")).toBe("true");
    expect(fallbackLink).toHaveAccessibleName("Account pool: Default Pool");
  });

  it("keeps HarnessPoolChip visible with fail-closed warning when harnesses.pool.effective is unreadable even with one pool", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") {
        return { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } };
      }
      if (method === "harnesses.pool.effective") {
        return {
          ok: true,
          payload: {
            sessionKey: "agent:coder:acp:broken",
            harness: "claude",
            projectId: "proj-alpha",
            source: "project",
            poolId: "deleted-pool",
            poolName: null,
            unreadable: true,
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const view = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:broken" />
      </MemoryRouter>,
    );
    const link = await trigger(view.container);
    expect(link.getAttribute("data-composer-pool-readonly")).toBe("deleted-pool");
    expect(link.getAttribute("data-pool-source")).toBe("project");
    expect(link).toHaveAccessibleName("Account pool: deleted-pool, Unavailable");
    fireEvent.focus(link);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Pays with: unavailable");
    expect(tooltip.textContent).toContain("runs stop rather than falling through");
  });

  it("falls back cleanly to the harness binding when harnesses.pool.effective is unsupported", async () => {
    state.chat = { ...state.chat, agentId: "coder" };
    state.request.mockImplementation(async (method: string) =>
      method === "pools.list"
        ? { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );

    const view = render(
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:old-gw" />
      </MemoryRouter>,
    );
    const link = await trigger(view.container);
    expect(link.getAttribute("data-pool-name")).toBe("G1");
    expect(link.getAttribute("data-pool-source")).toBeNull();
    fireEvent.focus(link);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("fallback pool");
    expect(tooltip.textContent).toContain("A chat, project or coder pool overrides it");
  });

  describe("while the harness's saved settings are damaged or can't be read", () => {
    const SESSION = "agent:coder:acp:1";
    const TWO_POOLS: AccountPool[] = [POOLS[0], { ...POOLS[0], id: "studio", name: "Studio Pool", isDefault: false }];
    const damaged = (resetKeeps: "rest" | "nothing") => ({
      transportMode: "endpoint-routed",
      storedSettings: { state: "damaged", resetKeeps },
    });
    /** The chat's own read, or null for a runtime without it. */
    const answerEffective = (effective: Record<string, unknown> | null, pools: AccountPool[] = TWO_POOLS) =>
      state.request.mockImplementation(async (method: string) => {
        if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools, agentPools: {} } };
        return effective && method === "harnesses.pool.effective"
          ? { ok: true, payload: { sessionKey: SESSION, harness: "claude", projectId: null, unreadable: false, ...effective } }
          : { ok: false, error: { message: `unknown method: ${method}` } };
      });
    beforeEach(() => answerEffective(null));
    const coderChip = (sessionKey: string | null = SESSION) => (
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey={sessionKey} />
      </MemoryRouter>
    );
    const renderCoderChip = (sessionKey: string | null = SESSION) => render(coderChip(sessionKey));
    const chipIn = (container: HTMLElement) => container.querySelector("[data-composer-pool-trigger]");
    const ownReads = () => state.request.mock.calls.filter(([method]) => method === "harnesses.pool.effective").length;
    const healthy = (poolId: string) => ({ transportMode: "endpoint-routed", storedSettings: { state: "ok" }, poolId });
    const routeTo = (source: "agent" | "project", agentId?: string) => {
      const activePool = { ...DEFAULT_CONTEXT.activePool!, id: "studio", name: "Studio Pool", source };
      setChat({ ...DEFAULT_CONTEXT, activePool });
      state.chat = { ...state.chat, agentId };
    };
    /** The chat's own read stays open until the returned function answers it. */
    const holdEffective = () => {
      let answer: (effective: Record<string, unknown>) => void = () => {};
      const before = state.request.getMockImplementation()!;
      state.request.mockImplementation((method: string, ...rest: unknown[]) =>
        method === "harnesses.pool.effective"
          ? new Promise((resolve) => {
              answer = (effective) =>
                resolve({ ok: true, payload: { sessionKey: SESSION, harness: "claude", projectId: null, unreadable: false, ...effective } });
            })
          : before(method, ...rest),
      );
      return (effective: Record<string, unknown>) => act(async () => answer(effective));
    };

    it.each([
      ["damaged", damaged("nothing"), "Saved settings are damaged", "Claude Code's saved settings are damaged", "choose a pool and reset"],
      ["only its pool damaged", damaged("rest"), "Saved pool is damaged", "Claude Code's saved pool is damaged", "choose a pool and reset"],
      [
        "unreadable",
        { transportMode: "endpoint-routed", storedSettings: { state: "unavailable" } },
        "Settings couldn't be read",
        "Couldn't read Claude Code's settings",
        "Try again in a moment. If this keeps happening, restart Arc.",
      ],
    ])("says so in a new chat, names no pool and opens the harness's page (%s)", async (_name, view, label, title, whatToDo) => {
      state.viewOf = { claude: view };
      const { container } = renderCoderChip(null);
      const link = await trigger(container);
      expect(link).toHaveAccessibleName(`Account pool: ${label}`);
      expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
      fireEvent.focus(link);
      const words = (await screen.findByRole("tooltip")).textContent;
      expect(words).toContain(title);
      expect(words).toContain(whatToDo);
      expect(words).not.toContain("Default Pool");
    });

    it("shows with one pool too, and gives the reason when the chat's own read says only unreadable", async () => {
      state.viewOf = { claude: damaged("rest") };
      answerEffective({ source: "harness", poolId: null, poolName: null, unreadable: true }, [POOLS[0]]);
      const { container } = renderCoderChip();
      await waitFor(() => expect(container.querySelector('[data-pool-source="harness"]')).toBeTruthy());
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Saved pool is damaged");
    });

    it("goes before an answer that still names the harness's pool, and not before a project's pool", async () => {
      state.viewOf = { claude: damaged("nothing") };
      answerEffective({ source: "harness", poolId: "studio", poolName: "Studio Pool" });
      const kept = renderCoderChip();
      await waitFor(() => expect(kept.container.querySelector('[data-pool-source="harness"]')).toBeTruthy());
      expect(await trigger(kept.container)).toHaveAccessibleName("Account pool: Saved settings are damaged");
      cleanup();
      clearEffectiveHarnessPoolCache();

      answerEffective({ source: "project", poolId: "studio", poolName: "Studio Pool" });
      const project = renderCoderChip();
      await waitFor(() => expect(project.container.querySelector('[data-pool-source="project"]')).toBeTruthy());
      expect(await trigger(project.container)).toHaveAccessibleName("Account pool: Studio Pool, Project");
    });

    it("goes by the harness the coder is set up on, not the one the chat runs on", async () => {
      state.chat = { ...state.chat, agentId: "coder" };
      state.agents = [{ id: "coder", executionKind: "acp", harness: { id: "codex" } }];
      state.viewOf = { claude: damaged("nothing"), codex: { transportMode: "endpoint-routed", poolId: "studio", poolName: "Studio Pool" } };
      const healthy = renderCoderChip();
      expect(await trigger(healthy.container)).toHaveAccessibleName("Account pool: Studio Pool");
      cleanup();

      state.viewOf = { claude: { transportMode: "endpoint-routed", poolId: "studio", poolName: "Studio Pool" }, codex: damaged("nothing") };
      const { container } = renderCoderChip();
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: Saved settings are damaged");
      expect(link).toHaveAttribute("href", "/admin/harnesses/codex");
    });

    it("leaves an ordinary agent's chat alone, which never runs on the harness's pool", async () => {
      state.agents = [{ id: "coder", executionKind: "embedded" }];
      state.viewOf = { claude: damaged("nothing") };
      answerEffective({ source: "agent", poolId: "default", poolName: "Default Pool" });
      const { container } = renderCoderChip();
      await waitFor(() => expect(container.querySelector('[data-pool-source="agent"]')).toBeTruthy());
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Default Pool");
    });

    it.each([
      ["agent", "Coder", "damaged", damaged("nothing")],
      ["project", "Project", "damaged", damaged("nothing")],
      ["project", "Project", "fine", healthy("default")],
    ] as const)("names the %s's pool in a new chat, since that one pays (%s, settings %s)", async (source, tag, _state, view) => {
      state.viewOf = { claude: view };
      routeTo(source);
      const { container } = renderCoderChip(null);
      const link = await trigger(container);
      expect(link).toHaveAccessibleName(`Account pool: Studio Pool, ${tag}`);
      expect(link).toHaveAttribute("data-pool-source", source);
      // The same page as once the chat has started.
      expect(link).toHaveAttribute("href", "/admin/harnesses");
    });

    it("doesn't warn in a new chat before its route has answered", async () => {
      state.viewOf = { claude: damaged("nothing") };
      setChat(NO_POOL_CONTEXT);
      state.chat = { ...state.chat, modelReady: false };
      const { container, rerender } = renderCoderChip(null);
      await waitFor(() => expect(state.request).toHaveBeenCalledWith("pools.list", {}));
      await act(async () => {});
      expect(chipIn(container)).toBeNull();
      state.chat = { ...state.chat, modelReady: true };
      rerender(coderChip(null));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Saved settings are damaged");
    });

    it.each([
      ["damaged", damaged("nothing")],
      ["fine", healthy("default")],
    ])("names no pool in a new chat from the route of the project switched away from (settings %s)", async (_state, view) => {
      state.viewOf = { claude: view };
      routeTo("project");
      const { container, rerender } = renderCoderChip(null);
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Studio Pool, Project");

      // The composer is on the other project, and its route hasn't answered, or never does.
      state.chat = { ...state.chat, blankChatProjectId: "p2" };
      rerender(coderChip(null));
      expect(chipIn(container)).toBeNull();
      // The Default Project has no id of its own there.
      state.chat = { ...state.chat, blankChatProjectId: undefined };
      rerender(coderChip(null));
      expect(chipIn(container)).toBeNull();

      const activePool = { ...DEFAULT_CONTEXT.activePool!, source: "project" as const };
      setChat({ ...DEFAULT_CONTEXT, activePool, projectPoolPolicy: { ...POLICY, projectId: "p2" } });
      rerender(coderChip(null));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Default Pool, Project");
    });

    it("keeps naming a pool picked in a new chat after a switch of project", async () => {
      setChat(DEFAULT_CONTEXT, { poolId: "studio", coversChildren: true });
      state.chat = { ...state.chat, blankChatProjectId: "p2" };
      const { container } = renderCoderChip(null);
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Studio Pool, Chat");
    });

    it("says that the project's pool was deleted in a new chat, rather than blaming the harness", async () => {
      state.viewOf = { claude: damaged("nothing") };
      const activePool = { ...DEFAULT_CONTEXT.activePool!, id: "gone", name: "Gone Pool", source: "project" as const, exists: false };
      setChat({ ...DEFAULT_CONTEXT, activePool });
      const { container } = renderCoderChip(null);
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Gone Pool, Deleted");
    });

    it("doesn't warn before the chat's own read has said that the harness's pool pays", async () => {
      state.viewOf = { claude: damaged("nothing") };
      const answer = holdEffective();
      const { container } = renderCoderChip();
      await waitFor(() => expect(ownReads()).toBe(1));
      await act(async () => {});
      expect(chipIn(container)).toBeNull();
      await answer({ source: "project", poolId: "studio", poolName: "Studio Pool" });
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Studio Pool, Project");
    });

    it("goes by the chat's route when its own read fails", async () => {
      state.viewOf = { claude: damaged("nothing") };
      routeTo("project", "coder");
      const { container } = renderCoderChip();
      await waitFor(() => expect(ownReads()).toBe(1));
      await act(async () => {});
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Studio Pool, Project");
    });

    it.each([
      ["named the old pool", { source: "harness", poolId: "studio", poolName: "Studio Pool" }],
      ["was unreadable", { source: "harness", poolId: null, poolName: null, unreadable: true }],
    ])("asks again after a repair, and shows nothing from the answer that %s meanwhile", async (_name, before) => {
      state.viewOf = { claude: damaged("nothing") };
      answerEffective(before);
      const { container, rerender } = renderCoderChip();
      await waitFor(() => expect(container.querySelector('[data-pool-source="harness"]')).toBeTruthy());
      const reads = ownReads();

      const answer = holdEffective();
      state.viewOf = { claude: healthy("default") };
      rerender(coderChip());
      await waitFor(() => expect(ownReads()).toBe(reads + 1));
      expect(chipIn(container)).toBeNull();
      await answer({ source: "harness", poolId: "default", poolName: "Default Pool" });
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Default Pool");
    });

    it("names no pool for a coder set up on a harness with its own sign-in, once the runtime says none is set", async () => {
      state.agents = [{ id: "coder", executionKind: "acp", harness: { id: "antigravity" } }];
      state.viewOf = { claude: healthy("studio"), antigravity: { transportMode: "machine-signed-in", storedSettings: { state: "ok" } } };
      answerEffective({ source: "legacy", poolId: null, poolName: null });
      const { container } = renderCoderChip();
      await waitFor(() => expect(ownReads()).toBe(1));
      await act(async () => {});
      expect(chipIn(container)).toBeNull();
    });
  });

  describe("on a coder's chat, before it is known which pool pays", () => {
    const SESSION = "agent:coder:acp:unknown";
    const fails = async () => ({ ok: false, error: { message: "The store is busy." } });
    const chip = (sessionKey: string | null) => (
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey={sessionKey} />
      </MemoryRouter>
    );
    const shown = (container: HTMLElement) =>
      container.querySelector("[data-composer-pool-trigger]")?.getAttribute("data-pool-name") ?? null;
    const answerOwnRead = (read: () => Promise<unknown>) =>
      state.request.mockImplementation((method: string) =>
        method === "pools.list"
          ? Promise.resolve({ ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } })
          : read(),
      );
    const setRoute = (poolContext: PoolContext) => {
      setChat(poolContext);
      state.chat = { ...state.chat, agentId: "coder" };
    };
    /** The pools are listed and the chat's own read, where it has one, was asked for. */
    const settled = async (sessionKey: string | null) => {
      await waitFor(() => expect(state.request).toHaveBeenCalledWith("pools.list", {}));
      if (sessionKey) {
        await waitFor(() =>
          expect(state.request).toHaveBeenCalledWith("harnesses.pool.effective", { sessionKey, harness: "claude" }),
        );
      }
      await act(async () => {});
    };

    it.each([
      ["a new chat", null, fails],
      ["an open chat whose own read is pending", SESSION, () => new Promise(() => {})],
      ["an open chat whose own read failed", SESSION, fails],
    ])("doesn't guess the harness's pool in %s until the route says that none is set above it", async (_name, sessionKey, read) => {
      answerOwnRead(read);
      setRoute(NO_POOL_CONTEXT);
      const { container, rerender } = render(chip(sessionKey));
      await settled(sessionKey);
      expect(shown(container)).toBeNull();

      setRoute(DEFAULT_CONTEXT);
      rerender(chip(sessionKey));
      expect(shown(container)).toBe("G1");
    });

    it.each([
      ["a new chat", null],
      ["an open chat", SESSION],
    ])("says in %s that it couldn't read which pool pays once every read has failed", async (_name, sessionKey) => {
      answerOwnRead(fails);
      setRoute(NO_POOL_CONTEXT);
      state.chat = { ...state.chat, poolRouteFailed: true };
      const { container, rerender } = render(chip(sessionKey));
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: Couldn't be read");
      expect(link).toHaveAttribute("href", "/admin/harnesses");
      fireEvent.focus(link);
      const words = (await screen.findByRole("tooltip")).textContent;
      expect(words).toContain("Couldn't read which pool pays");
      expect(words).toContain(
        "If you send a message, an account you can't see here may pay for it. Reload the page to try again. If this keeps happening, restart Arc.",
      );

      // The next answer names the pool again.
      setRoute(DEFAULT_CONTEXT);
      rerender(chip(sessionKey));
      expect(shown(container)).toBe("G1");
    });

    it.each([
      ["said that none is set", DEFAULT_CONTEXT],
      ["named the project's pool", { ...DEFAULT_CONTEXT, activePool: { ...DEFAULT_CONTEXT.activePool!, id: "claude-code", name: "Claude Code", source: "project" as const } }],
      ["named the chat's own pool", G1_CONTEXT],
    ])("names no pool from an older route that %s once the newest read has failed", async (_name, older) => {
      answerOwnRead(fails);
      setRoute(older);
      const { container, rerender } = render(chip(SESSION));
      await settled(SESSION);
      expect(shown(container)).toBe(older === DEFAULT_CONTEXT ? "G1" : older.activePool!.name);

      state.chat = { ...state.chat, poolRouteFailed: true };
      rerender(chip(SESSION));
      expect(shown(container)).toBe("Couldn't be read");
    });

    it("doesn't blame the harness's damaged settings while it isn't known that its pool pays", async () => {
      answerOwnRead(fails);
      setRoute(DEFAULT_CONTEXT);
      state.chat = { ...state.chat, poolRouteFailed: true };
      state.viewOf = { claude: { transportMode: "endpoint-routed", storedSettings: { state: "damaged", resetKeeps: "nothing" } } };
      const { container } = render(chip(SESSION));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Couldn't be read");
    });

    it("keeps the chat's own answer when only the route's read fails", async () => {
      answerOwnRead(async () => ({
        ok: true,
        payload: { sessionKey: SESSION, harness: "claude", projectId: "p1", source: "project", poolId: "claude-code", poolName: "Claude Code", unreadable: false },
      }));
      setRoute(DEFAULT_CONTEXT);
      state.chat = { ...state.chat, poolRouteFailed: true };
      const { container } = render(chip(SESSION));
      await waitFor(() => expect(shown(container)).toBe("Claude Code"));
    });

    it("shows also while the unreadable pools leave the Default Pool alone in the list", async () => {
      state.request.mockImplementation(async (method: string) =>
        method === "pools.list"
          ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {}, storeUnavailable: true } }
          : { ok: false, error: { message: "The store is busy." } },
      );
      setRoute({ ...DEFAULT_CONTEXT, activePool: { ...DEFAULT_CONTEXT.activePool!, storeUnavailableFenced: true } });
      const { container } = render(chip(null));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Couldn't be read");
    });

    it("says so too when no pool is set above the harness's and its settings couldn't be read", async () => {
      answerOwnRead(fails);
      setRoute(DEFAULT_CONTEXT);
      state.viewOf = { claude: null };
      state.harnessError = "harnesses.pool.get failed";
      const { container } = render(chip(SESSION));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Couldn't be read");
    });

    it("says Pool unavailable and never names Default Pool when harnesses.pool.get sets poolUnreadable", async () => {
      answerOwnRead(fails);
      setRoute(DEFAULT_CONTEXT);
      state.viewOf = {
        claude: {
          transportMode: "endpoint-routed",
          storedSettings: { state: "ok" },
          poolUnreadable: true,
        },
      };
      const { container } = render(chip(null));
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: Pool unavailable, Unavailable");
      expect(link.getAttribute("data-composer-pool-readonly")).toBe("unreadable");
      expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
      fireEvent.focus(link);
      const words = (await screen.findByRole("tooltip")).textContent;
      expect(words).toContain("Pool unavailable");
      expect(words).toContain(
        "If you send a message, an account you can't see here may pay for it. Reload the page to try again. If this keeps happening, restart Arc.",
      );
      expect(words).not.toContain("Default Pool");
    });

    it("shows Pool unavailable on a single-pool install when harnesses.pool.get sets poolUnreadable", async () => {
      state.request.mockImplementation(async (method: string) =>
        method === "pools.list"
          ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } }
          : { ok: false, error: { message: "The store is busy." } },
      );
      setRoute(DEFAULT_CONTEXT);
      state.viewOf = {
        claude: {
          transportMode: "endpoint-routed",
          storedSettings: { state: "ok" },
          poolUnreadable: true,
        },
      };
      const { container } = render(chip(null));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Pool unavailable, Unavailable");
    });

    it("shows Pool unavailable in a started chat on an unbound harness when harnesses.pool.effective answers legacy with no poolId and poolUnreadable is true", async () => {
      answerOwnRead(async () => ({
        ok: true,
        payload: {
          sessionKey: SESSION,
          harness: "claude",
          source: "legacy",
          poolId: null,
          poolName: null,
          unreadable: false,
        },
      }));
      setRoute(DEFAULT_CONTEXT);
      state.viewOf = {
        claude: {
          transportMode: "endpoint-routed",
          storedSettings: { state: "ok" },
          poolUnreadable: true,
        },
      };
      const { container } = render(chip(SESSION));
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: Pool unavailable, Unavailable");
      expect(link.getAttribute("data-composer-pool-readonly")).toBe("unreadable");
      expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
      fireEvent.focus(link);
      const words = (await screen.findByRole("tooltip")).textContent;
      expect(words).toContain("Pool unavailable");
      expect(words).toContain(
        "If you send a message, an account you can't see here may pay for it. Reload the page to try again. If this keeps happening, restart Arc.",
      );
      expect(words).not.toContain("Default Pool");
    });

    it("keeps naming a picked or project pool even when the harness's own pool is unreadable", async () => {
      answerOwnRead(fails);
      setRoute({
        ...DEFAULT_CONTEXT,
        activePool: { ...DEFAULT_CONTEXT.activePool!, id: "claude-code", name: "Claude Code", source: "project" as const },
      });
      state.viewOf = {
        claude: {
          transportMode: "endpoint-routed",
          storedSettings: { state: "ok" },
          poolUnreadable: true,
        },
      };
      const { container } = render(chip(null));
      await settled(null);
      expect(shown(container)).toBe("Claude Code");
    });

    it("doesn't name the harness's pool while the route says the chat inherited one, or can't read the pools", async () => {
      answerOwnRead(fails);
      const route = DEFAULT_CONTEXT.activePool!;
      setRoute({ ...DEFAULT_CONTEXT, activePool: { ...route, id: "claude-code", name: "Claude Code", source: "session_inherited" } });
      const { container, rerender } = render(chip(SESSION));
      await settled(SESSION);
      expect(shown(container)).toBe("Couldn't be read");

      setRoute({ ...DEFAULT_CONTEXT, activePool: { ...route, storeUnavailableFenced: true } });
      rerender(chip(SESSION));
      expect(shown(container)).toBe("Couldn't be read");
    });
  });

  describe("on a harness chat of an ordinary agent, which Coders doesn't list", () => {
    const active = (id: string, name: string, source: string) => ({
      ...DEFAULT_CONTEXT,
      activePool: { ...DEFAULT_CONTEXT.activePool!, id, name, source },
    });

    async function renderHarnessChip(
      effective: Record<string, unknown>,
      context: unknown,
      agent: { id: string; executionKind?: string } | null = { id: "scout", executionKind: "embedded" },
    ) {
      state.request.mockImplementation(async (method: string) =>
        method === "pools.list"
          ? { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }
          : {
              ok: true,
              payload: { sessionKey: "agent:scout:acp:1", harness: "claude", projectId: null, unreadable: false, ...effective },
            },
      );
      state.agents = agent ? [agent] : [];
      state.chat = { agentId: "scout", poolContext: context, poolDraft: null, selectPool: state.selectPool };
      const { container } = render(
        <MemoryRouter>
          <HarnessPoolChip harness="claude" sessionKey="agent:scout:acp:1" />
        </MemoryRouter>,
      );
      await waitFor(() => expect(container.querySelector(`[data-pool-source="${effective.source}"]`)).toBeTruthy());
      const link = container.querySelector<HTMLAnchorElement>("[data-composer-pool-trigger]")!;
      fireEvent.focus(link);
      return { link, words: (await screen.findByRole("tooltip")).textContent };
    }

    const FALLBACK = { source: "agent", poolId: "default", poolName: "Default Pool" };
    /** The chat's own Account pool page, from an address that isn't the chat's. */
    const POOL_PAGE = "/chat/agent/scout/acp/1?settings=account-pool";

    it("opens the chat's Account pool page and says no pool is set when the chat falls back to the Default Pool", async () => {
      const { link, words } = await renderHarnessChip(FALLBACK, DEFAULT_CONTEXT);
      expect(link).toHaveAttribute("href", POOL_PAGE);
      expect(words).toContain("Change it in Chat settings.");
      expect(link).toHaveAccessibleName("Account pool: Default Pool");
      expect(link).toHaveAttribute("data-pool-quiet", "true");
      expect(words).toContain("Default Pool is in force: no chat, agent or project pool is set.");
      expect(words).not.toMatch(/coder|Harnesses/);
    });

    it("says the agent's own pool is set on the agent, and opens the chat's page to change it", async () => {
      const { link, words } = await renderHarnessChip(
        { source: "agent", poolId: "g1", poolName: "G1" },
        active("g1", "G1", "agent"),
      );
      expect(link).toHaveAttribute("href", POOL_PAGE);
      expect(link).toHaveAccessibleName("Account pool: G1, Agent");
      expect(words).toContain("set on this agent");
      expect(words).not.toMatch(/coder|Harnesses/);
    });

    it("says the Default Pool is the agent's own when it is set on the agent", async () => {
      const { link, words } = await renderHarnessChip(FALLBACK, active("default", "Default Pool", "agent"));
      expect(link).toHaveAccessibleName("Account pool: Default Pool, Agent");
      expect(words).toContain("set on this agent");
    });

    it("gives no reason for the Default Pool while the chat's route isn't known", async () => {
      const { link, words } = await renderHarnessChip(FALLBACK, { ...DEFAULT_CONTEXT, activePool: null });
      expect(link).toHaveAttribute("href", POOL_PAGE);
      expect(words).toContain("Default Pool is in force.");
      expect(words).not.toMatch(/set on this|from this/);
    });

    it("opens Accounts & Pools instead while the pool can't be read, when the chat's page can change nothing", async () => {
      const project = { source: "project", poolId: "claude-code", poolName: "Claude Code" };
      expect((await renderHarnessChip(project, DEFAULT_CONTEXT)).link).toHaveAttribute("href", POOL_PAGE);
      cleanup();
      clearEffectiveHarnessPoolCache();
      const { link, words } = await renderHarnessChip({ ...project, unreadable: true }, DEFAULT_CONTEXT);
      expect(link).toHaveAttribute("href", "/admin/accounts");
      expect(words).not.toMatch(/Harnesses|Chat settings/);
    });

    it("leads to the page when the chat's pool was deleted and only one is left", async () => {
      state.request.mockImplementation(async (method: string) =>
        method === "pools.list"
          ? { ok: true, payload: { defaultPoolId: "default", pools: [POOLS[0]], agentPools: {} } }
          : {
              ok: true,
              payload: { sessionKey: "agent:scout:acp:1", harness: "claude", projectId: null, source: "session", poolId: "gone", poolName: "gone", unreadable: false },
            },
      );
      state.agents = [{ id: "scout", executionKind: "embedded" }];
      const gone = { ...G1_CONTEXT, activePool: { ...G1_CONTEXT.activePool!, id: "gone", name: "gone", exists: false } };
      state.chat = { agentId: "scout", poolContext: gone, poolDraft: null, selectPool: state.selectPool };
      const { container } = render(
        <MemoryRouter>
          <HarnessPoolChip harness="claude" sessionKey="agent:scout:acp:1" />
        </MemoryRouter>,
      );
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: gone, Deleted");
      expect(link).toHaveAttribute("href", POOL_PAGE);
      fireEvent.focus(link);
      const words = (await screen.findByRole("tooltip")).textContent;
      expect(words).toContain("was deleted, so nothing runs on it. Change it in Chat settings.");
    });

    it("names the new pool once the chat's pool has been changed", async () => {
      const { link } = await renderHarnessChip(FALLBACK, DEFAULT_CONTEXT);
      expect(link.getAttribute("data-pool-name")).toBe("Default Pool");
      const answer = state.request.getMockImplementation()!;
      state.request.mockImplementation(async (method: string) =>
        method === "harnesses.pool.effective"
          ? {
              ok: true,
              payload: { sessionKey: "agent:scout:acp:1", harness: "claude", projectId: null, source: "session", poolId: "g1", poolName: "G1", unreadable: false },
            }
          : answer(method),
      );
      act(() => markModelCatalogChanged());
      await waitFor(() => expect(link.getAttribute("data-pool-name")).toBe("G1"));
      expect(link).toHaveAttribute("href", POOL_PAGE);
    });

    describe("after the chat's pool was changed", () => {
      const KEY = "agent:scout:acp:1";
      const answerPool = (read: () => Promise<unknown>) => {
        const answer = state.request.getMockImplementation()!;
        state.request.mockImplementation((method: string) =>
          method === "harnesses.pool.effective" ? read() : answer(method),
        );
      };
      const fails = async () => ({ ok: false, error: { message: "The store is busy." } });
      const written = () =>
        act(async () => {
          noteChatPoolWritten(KEY);
          markModelCatalogChanged();
        });
      const chip = () => (
        <MemoryRouter>
          <HarnessPoolChip harness="claude" sessionKey={KEY} />
        </MemoryRouter>
      );
      const shown = (container: HTMLElement) =>
        container.querySelector("[data-composer-pool-trigger]")?.getAttribute("data-pool-name") ?? null;
      /** A chat of an ordinary agent on G1, with both reads answered. */
      const onPool = async (context: PoolContext = G1_CONTEXT) => {
        state.agents = [{ id: "scout", executionKind: "embedded" }];
        state.chat = { agentId: "scout", poolContext: context, poolDraft: null, selectPool: state.selectPool };
        const { id: poolId, name: poolName } = context.activePool!;
        answerPool(async () => ({
          ok: true,
          payload: { sessionKey: KEY, harness: "claude", projectId: null, source: "session", poolId, poolName, unreadable: false },
        }));
        const view = render(chip());
        await waitFor(() => expect(shown(view.container)).toBe(poolName));
        return view;
      };
      const outdate = () => {
        state.chat = { ...state.chat, poolContextOutdated: true };
      };

      it("never names the old pool when both reads fail", async () => {
        const { container } = await onPool();
        answerPool(fails);
        outdate();
        await written();
        expect(shown(container)).toBeNull();
      });

      it("names the pool of the chat's route when only the chat's own read fails", async () => {
        const { container } = await onPool();
        answerPool(fails);
        const picked = { ...G1_CONTEXT.activePool!, id: "claude-code", name: "Claude Code" };
        state.chat = { ...state.chat, poolContext: { ...G1_CONTEXT, activePool: picked } };
        await written();
        expect(shown(container)).toBe("Claude Code");
      });

      it.each([
        ["names the chat's own pool", G1_CONTEXT],
        ["says that the chat's pool was deleted", { ...G1_CONTEXT, activePool: { ...G1_CONTEXT.activePool!, id: "gone", name: "gone", exists: false } }],
      ])("shows no icon from an older route that %s once the newest read has failed", async (_name, older) => {
        state.agents = [{ id: "scout", executionKind: "embedded" }];
        state.chat = { agentId: "scout", poolContext: older, poolDraft: null, selectPool: state.selectPool };
        answerPool(fails);
        const { container, rerender } = render(chip());
        await waitFor(() => expect(shown(container)).toBe(older.activePool!.name));
        // An approved card can set the chat's pool without marking the route as outdated.
        state.chat = { ...state.chat, poolRouteFailed: true };
        rerender(chip());
        expect(shown(container)).toBeNull();
      });

      it("doesn't call the chat's pool deleted once another was picked and only the route's read fails", async () => {
        const gone = { ...G1_CONTEXT, activePool: { ...G1_CONTEXT.activePool!, id: "gone", name: "gone", exists: false } };
        const { container } = await onPool(gone);
        answerPool(async () => ({
          ok: true,
          payload: { sessionKey: KEY, harness: "claude", projectId: null, source: "session", poolId: "default", poolName: "Default Pool", unreadable: false },
        }));
        outdate();
        await written();
        await waitFor(() => expect(shown(container)).toBe("Default Pool"));
      });

      it("asks again when the chat was changed elsewhere, and keeps its answer when that read fails", async () => {
        const { container } = await onPool();
        answerPool(fails);
        await act(async () => noteChatPoolMayHaveChanged(KEY));
        expect(shown(container)).toBe("G1");
        answerPool(async () => ({
          ok: true,
          payload: { sessionKey: KEY, harness: "claude", projectId: null, source: "project", poolId: "claude-code", poolName: "Claude Code", unreadable: false },
        }));
        await act(async () => noteChatPoolMayHaveChanged(KEY));
        await waitFor(() => expect(shown(container)).toBe("Claude Code"));
      });
    });

    it("doesn't say an unreadable Default Pool is set on the agent", async () => {
      const { link, words } = await renderHarnessChip({ ...FALLBACK, unreadable: true }, DEFAULT_CONTEXT);
      expect(link).toHaveAttribute("href", "/admin/accounts");
      expect(link).toHaveAccessibleName("Account pool: Default Pool, Unavailable");
      expect(words).toContain(
        "Default Pool could not be read, so runs stop rather than falling through. Fix it on Accounts & Pools.",
      );
      expect(words).not.toContain("set on this agent");
    });

    it.each([
      ["is still pending", () => new Promise(() => {})],
      ["fails", async () => ({ ok: false, error: { message: "The store is busy." } })],
    ])("shows no icon while the chat's pool read %s, where a harness agent's chat keeps its own", async (_name, read) => {
      state.request.mockImplementation((method: string) =>
        method === "pools.list"
          ? Promise.resolve({ ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } })
          : read(),
      );
      state.agents = [
        { id: "scout", executionKind: "embedded" },
        { id: "coder", executionKind: "acp" },
      ];
      state.chat = { ...state.chat, agentId: "coder" };
      const { container } = render(
        <MemoryRouter>
          <div data-testid="ordinary">
            <HarnessPoolChip harness="claude" sessionKey="agent:scout:acp:1" />
          </div>
          <div data-testid="coder">
            <HarnessPoolChip harness="claude" sessionKey="agent:coder:acp:1" />
          </div>
        </MemoryRouter>,
      );
      await waitFor(() =>
        expect(container.querySelector('[data-testid="coder"] [data-composer-pool-trigger]')).toHaveAttribute(
          "href",
          "/admin/harnesses/claude",
        ),
      );
      await act(async () => {});
      expect(container.querySelector('[data-testid="ordinary"] [data-composer-pool-trigger]')).toBeNull();
    });

    it.each([
      ["a harness agent", { id: "scout", executionKind: "acp" }],
      ["an agent the roster hasn't described", { id: "scout" }],
      ["an agent the roster doesn't have", null],
    ])("leaves the link to Coders for %s", async (_name, agent) => {
      const { link, words } = await renderHarnessChip(
        { source: "agent", poolId: "g1", poolName: "G1" },
        active("g1", "G1", "agent"),
        agent,
      );
      expect(link).toHaveAttribute("href", "/admin/harnesses");
      expect(words).toContain("set on this coder");
      expect(words).not.toContain("Chat settings");
    });
  });

  describe("HarnessPoolChip with a pool picked before the first message", () => {
    const harnessChip = (sessionKey: string | null = null) => (
      <MemoryRouter>
        <HarnessPoolChip harness="claude" sessionKey={sessionKey} />
      </MemoryRouter>
    );
    const effectiveReads = () =>
      state.request.mock.calls.filter(([method]) => method === "harnesses.pool.effective").length;

    it("names the picked pool instead of the harness's own, and says how to change it", async () => {
      setChat(DEFAULT_CONTEXT, { poolId: "claude-code", coversChildren: true });
      const { container } = render(harnessChip());
      const link = await trigger(container);
      expect(link.getAttribute("data-composer-pool-readonly")).toBe("claude-code");
      expect(link.getAttribute("data-pool-source")).toBe("session");
      expect(link).toHaveAccessibleName("Account pool: Claude Code, Chat");
      expect(link).toHaveAttribute("href", "/admin/accounts?pool=claude-code");
      fireEvent.focus(link);
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip.textContent).toContain("Claude Code is in force: set on this chat.");
      expect(tooltip.textContent).toContain("choose Arc under Run on");
    });

    describe("with an agent whose own harness may run on its own sign-in", () => {
      const before = state.harnessView;
      afterEach(() => {
        state.harnessView = before;
      });
      const chip = (runOn: string | null) => {
        state.chat = {
          poolContext: DEFAULT_CONTEXT,
          poolDraft: { poolId: "claude-code", coversChildren: true },
          runOn,
          selectPool: state.selectPool,
        };
        return (
          <MemoryRouter>
            <HarnessPoolChip harness="antigravity" />
          </MemoryRouter>
        );
      };
      const shown = (container: HTMLElement) => container.querySelector("[data-composer-pool-trigger]");

      it("names the picked pool only on another harness, since at the usual place the sign-in pays", async () => {
        state.harnessView = { ...before, transportMode: "machine-signed-in" };
        const { container, rerender } = render(chip("claude"));
        expect(await trigger(container)).toHaveAccessibleName("Account pool: Claude Code, Chat");
        rerender(chip(null));
        expect(shown(container)).toBeNull();
        rerender(chip("claude"));
        expect(shown(container)).not.toBeNull();
        rerender(chip("antigravity"));
        expect(shown(container)).toBeNull();
      });

      it("names no pool at the usual place while the harness's settings are unread, picked or not", async () => {
        state.harnessView = null;
        const { container, rerender } = render(chip("claude"));
        await trigger(container);
        rerender(chip(null));
        expect(shown(container)).toBeNull();
        setChat(DEFAULT_CONTEXT);
        rerender(
          <MemoryRouter>
            <HarnessPoolChip harness="antigravity" />
          </MemoryRouter>,
        );
        expect(shown(container)).toBeNull();
      });
    });

    describe("in a started chat with no pick", () => {
      const before = state.harnessView;
      afterEach(() => {
        state.harnessView = before;
      });
      const key = "agent:coder:acp:started";
      const PROJECT = {
        sessionKey: key,
        harness: "claude",
        projectId: "p1",
        source: "project",
        poolId: "claude-code",
        poolName: "Claude Code",
        unreadable: false,
      };
      const answerOwnRead = (read: () => Promise<unknown>) =>
        state.request.mockImplementation((method: string) =>
          method === "pools.list"
            ? Promise.resolve({ ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } })
            : read(),
        );
      const setRoute = (poolContext: PoolContext) => {
        state.chat = { agentId: "coder", poolContext, poolDraft: null, selectPool: state.selectPool };
      };
      const chipFor = (harness: string) => (
        <MemoryRouter>
          <HarnessPoolChip harness={harness} sessionKey={key} />
        </MemoryRouter>
      );

      it("shows the chat's own read once it has answered, whatever its route names", async () => {
        answerOwnRead(async () => ({ ok: true, payload: PROJECT }));
        setRoute(G1_CONTEXT);
        const { container } = render(chipFor("claude"));
        await waitFor(() => expect(container.querySelector('[data-pool-source="project"]')).toBeTruthy());
        expect(await trigger(container)).toHaveAccessibleName("Account pool: Claude Code, Project");
      });

      it("never names a pool stored on the chat that its route passes over, while that read is pending", async () => {
        answerOwnRead(() => new Promise(() => {}));
        setRoute({
          ...G1_CONTEXT,
          activePool: { ...G1_CONTEXT.activePool!, id: "default", name: "Default Pool", source: "project" },
          sessionPool: { poolId: "claude-code", assignedBy: "agent", coversChildren: true },
        });
        const { container, rerender } = render(chipFor("claude"));
        await waitFor(() => expect(effectiveReads()).toBe(1));
        expect((await trigger(container)).getAttribute("data-pool-name")).not.toBe("Claude Code");

        // One the route does give as set on the chat is named meanwhile, also with the harness's settings unread.
        state.harnessView = null;
        setRoute(G1_CONTEXT);
        rerender(chipFor("claude"));
        expect(await trigger(container)).toHaveAccessibleName("Account pool: G1, Chat");
      });

      it("with the harness's settings unread, shows no pool on its own sign-in and still warns for another harness", async () => {
        state.harnessView = null;
        setRoute(DEFAULT_CONTEXT);
        answerOwnRead(async () => ({ ok: true, payload: PROJECT }));
        const own = render(chipFor("antigravity"));
        await waitFor(() => expect(effectiveReads()).toBe(1));
        await act(async () => {});
        expect(own.container.querySelector("[data-composer-pool-trigger]")).toBeNull();
        cleanup();

        answerOwnRead(async () => ({ ok: true, payload: { ...PROJECT, unreadable: true } }));
        const { container } = render(chipFor("claude"));
        await waitFor(() => expect(container.querySelector('[data-pool-source="project"]')).toBeTruthy());
        expect(await trigger(container)).toHaveAccessibleName("Account pool: claude-code, Unavailable");
      });

      it.each([
        ["has failed", { ok: false, error: { message: "The store is busy." } }],
        ["names none", { ok: true, payload: { ...PROJECT, source: "legacy", poolId: null, poolName: null } }],
      ])("names no pool while the harness's settings are unread and the chat's own read %s", async (_name, answer) => {
        state.harnessView = null;
        setRoute(DEFAULT_CONTEXT);
        answerOwnRead(async () => answer);
        const { container, rerender } = render(chipFor("claude"));
        await waitFor(() => expect(effectiveReads()).toBe(1));
        await act(async () => {});
        expect(container.querySelector("[data-composer-pool-trigger]")).toBeNull();

        // Once the harness's settings are read, its fallback pool is known.
        state.harnessView = before;
        rerender(chipFor("claude"));
        expect((await trigger(container)).getAttribute("data-pool-name")).toBe("G1");
      });
    });

    it("says a picked pool was deleted rather than naming another", async () => {
      setChat(DEFAULT_CONTEXT, { poolId: "gone", coversChildren: true });
      const { container } = render(harnessChip());
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: gone, Deleted");
      expect(link).toHaveAttribute("href", "/admin/accounts");
    });

    it.each([
      ["a harness agent", "acp"],
      ["an ordinary agent", "embedded"],
    ])("keeps naming the stored pick for %s when it settles, also when the chat's own pool read fails", async (_name, executionKind) => {
      state.agents = [{ id: "scout", executionKind }];
      const key = "agent:scout:acp:1";
      const base = { agentId: "scout", selectPool: state.selectPool };
      state.chat = {
        ...base,
        poolContext: DEFAULT_CONTEXT,
        poolDraft: { poolId: "claude-code", coversChildren: true, sent: true },
      };
      const { container, rerender } = render(harnessChip(key));
      await trigger(container);
      const named = () => container.querySelector("[data-composer-pool-trigger]")?.getAttribute("data-pool-name");

      state.chat = {
        ...base,
        poolDraft: null,
        poolContext: {
          ...G1_CONTEXT,
          activePool: { ...G1_CONTEXT.activePool!, id: "claude-code", name: "Claude Code" },
          sessionPool: { poolId: "claude-code", assignedBy: "operator", coversChildren: true },
        },
      };
      rerender(harnessChip(key));
      // The first render without the pick: no wait, so a frame that names another pool fails here.
      expect(named()).toBe("Claude Code");
      await waitFor(() => expect(effectiveReads()).toBe(1));
      await act(async () => {});
      expect(named()).toBe("Claude Code");
    });

    it("names the pool set for the chat since, once the pick that went out with its first message is settled", async () => {
      state.agents = [{ id: "scout", executionKind: "embedded" }];
      const key = "agent:scout:acp:1";
      const base = { agentId: "scout", selectPool: state.selectPool };
      state.chat = {
        ...base,
        poolContext: DEFAULT_CONTEXT,
        poolDraft: { poolId: "claude-code", coversChildren: true, sent: true },
      };
      const { container, rerender } = render(harnessChip(key));
      expect(await trigger(container)).toHaveAttribute("data-pool-name", "Claude Code");

      state.chat = { ...base, poolDraft: null, poolContext: G1_CONTEXT };
      rerender(harnessChip(key));
      expect(container.querySelector("[data-composer-pool-trigger]")).toHaveAttribute(
        "data-pool-name",
        G1_CONTEXT.activePool!.name,
      );
    });

    it("shows nothing until the pools are read, so a picked pool never looks deleted meanwhile", async () => {
      let answer: (value: unknown) => void = () => {};
      state.request.mockImplementation((method: string) =>
        method === "pools.list"
          ? new Promise((resolve) => (answer = resolve))
          : Promise.resolve({ ok: false, error: { message: `unknown method: ${method}` } }),
      );
      setChat(DEFAULT_CONTEXT, { poolId: "claude-code", coversChildren: true });
      const { container } = render(harnessChip());
      await waitFor(() => expect(state.request).toHaveBeenCalledWith("pools.list", {}));
      expect(container.querySelector("[data-composer-pool-trigger]")).toBeNull();

      await act(async () => answer({ ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }));
      expect(await trigger(container)).toHaveAccessibleName("Account pool: Claude Code, Chat");
    });

    it("names it on an ordinary agent's harness chat too, before the chat's own pool is read", async () => {
      state.agents = [{ id: "scout", executionKind: "embedded" }];
      state.chat = {
        agentId: "scout",
        poolContext: DEFAULT_CONTEXT,
        poolDraft: { poolId: "claude-code", coversChildren: true, sent: true },
        selectPool: state.selectPool,
      };
      const { container } = render(harnessChip("agent:scout:acp:1"));
      const link = await trigger(container);
      expect(link).toHaveAccessibleName("Account pool: Claude Code, Chat");
      expect(link).toHaveAttribute("href", "/admin/accounts?pool=claude-code");
      expect(effectiveReads()).toBe(0);
      // Its first message has gone out, so where to change the pick is no longer said.
      fireEvent.focus(link);
      expect((await screen.findByRole("tooltip")).textContent).not.toContain("Run on");
    });

    it("reads the chat's own pool only once the pick is settled", async () => {
      const key = "agent:coder:acp:just-started";
      state.request.mockImplementation(async (method: string) => {
        if (method === "pools.list") {
          return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
        }
        if (method === "harnesses.pool.effective") {
          return {
            ok: true,
            payload: { sessionKey: key, harness: "claude", projectId: null, source: "project", poolId: "g1", poolName: "G1", unreadable: false },
          };
        }
        return { ok: false, error: { message: `unknown method: ${method}` } };
      });
      setChat(DEFAULT_CONTEXT, { poolId: "claude-code", coversChildren: true });
      const { container, rerender } = render(harnessChip(key));
      expect((await trigger(container)).getAttribute("data-pool-name")).toBe("Claude Code");
      expect(effectiveReads()).toBe(0);

      setChat(DEFAULT_CONTEXT);
      rerender(harnessChip(key));
      await waitFor(() => expect(container.querySelector('[data-pool-source="project"]')).toBeTruthy());
      expect((await trigger(container)).getAttribute("data-pool-name")).toBe("G1");
    });
  });

  it("opens the chooser with the pool in force marked, and Chat settings and Accounts & Pools beneath", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
    expect(list.querySelector('[data-pool-option="g1"]')?.textContent).toContain("In force");
    expect(screen.getByRole("link", { name: "Chat settings…" }).getAttribute("href")).toBe("/chat?settings=account-pool");
    expect(screen.getByRole("link", { name: /Accounts & Pools/ }).getAttribute("href")).toBe("/admin/accounts");
  });

  it("offers no Chat settings link on a chat that has not started", async () => {
    const { container } = renderChip(null);
    fireEvent.click(await trigger(container));
    await screen.findByRole("listbox");
    expect(screen.queryByRole("link", { name: "Chat settings…" })).toBeNull();
  });

  it("offers no Chat settings link when the Account pool tab does not apply to this chat", async () => {
    state.settingsAreas = [{ id: "all", sections: [{ id: "all" }] }];
    const { container } = renderChip("agent:main:aa:1");
    fireEvent.click(await trigger(container));
    await screen.findByRole("listbox");
    expect(screen.queryByRole("link", { name: "Chat settings…" })).toBeNull();
  });

  it("caps the desktop popover to available height and scrolls the pool list inside it", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
    const popoverContent = list.closest<HTMLElement>('[aria-label="Account pool"]');
    expect(popoverContent).toBeTruthy();
    expect(popoverContent?.className).toContain("--radix-popover-content-available-height");
    expect(popoverContent?.className).toContain("flex-col");
    const scroll = popoverContent?.querySelector<HTMLElement>("[data-pool-scroll]");
    expect(scroll).toBeTruthy();
    expect(scroll?.className).toContain("overflow-y-auto");
    expect(scroll?.contains(list)).toBe(true);
    // Summary heading and footer stay pinned outside the scrollable list so neither clips out of reach.
    expect(scroll?.contains(popoverContent?.querySelector("[data-pool-summary]") ?? null)).toBe(false);
    expect(scroll?.contains(screen.getByRole("link", { name: /Accounts & Pools/ }))).toBe(false);
  });

  it("writes a pick inside the project's allowed pools at once, with no question", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox");
    fireEvent.click(list.querySelector('[data-pool-option="default"]')!);
    await waitFor(() => expect(state.selectPool).toHaveBeenCalledWith("default"));
    expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
  });

  it("asks before running the chat on a pool outside the project, and writes only on Use", async () => {
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox");
    fireEvent.click(list.querySelector('[data-pool-option="g1"]')!);

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
    expect(dialog.querySelector('[data-pool-fact="payer"]')?.textContent).toBe("G1 (g1)");
    expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Default Pool");
    expect(dialog.querySelector('[data-pool-fact="applies-to"]')?.textContent).toBe("This chat and helpers it starts");
    expect(state.selectPool).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(state.selectPool).not.toHaveBeenCalled();

    fireEvent.click(await trigger(container));
    fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="g1"]')!);
    fireEvent.click(await screen.findByRole("button", { name: "Use G1" }));
    await waitFor(() => expect(state.selectPool).toHaveBeenCalledWith("g1"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("asks too when clearing the chat's pool would fall back to a pool outside the project", async () => {
    setChat({
      ...G1_CONTEXT,
      activePool: {
        ...G1_CONTEXT.activePool!,
        inheritedFallback: { id: "claude-code", name: "Claude Code", source: "agent" },
      },
    });
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="inherit"]')!);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use Claude Code outside Example Org's allowed pools?");
    expect(state.selectPool).not.toHaveBeenCalled();
  });

  it("draws nothing outside a chat model, and nothing on a runtime without pools", async () => {
    state.chat = null;
    const outside = renderChip();
    expect(outside.container.querySelector("[data-composer-pool-trigger]")).toBeNull();
    cleanup();

    setChat(DEFAULT_CONTEXT);
    state.request.mockImplementation(async () => ({ ok: false, error: { message: "unknown method: pools.list" } }));
    const unsupported = renderChip();
    await waitFor(() => expect(state.request).toHaveBeenCalled());
    expect(unsupported.container.querySelector("[data-composer-pool-trigger]")).toBeNull();
  });

  it.each(["inherited", "agent", null] as const)(
    "saves a click on the shown allowed pool when assignedBy is %s",
    async (assignedBy) => {
      setChat({
        activePool: {
          id: "default",
          name: "Default Pool",
          source: assignedBy === "inherited" ? "session_inherited" : "session_explicit",
          exists: true,
          payerSummary: "Default Pool (instance default accounts)",
          inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
        },
        sessionPool: { poolId: "default", assignedBy, coversChildren: true },
        projectPoolPolicy: POLICY,
      });
      const { container } = renderChip();
      fireEvent.click(await trigger(container));
      const list = await screen.findByRole("listbox");
      fireEvent.click(list.querySelector('[data-pool-option="default"]')!);
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledTimes(1));
      expect(state.selectPool).toHaveBeenCalledWith("default");
      expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
    },
  );

  it.each(["inherited", "agent", null] as const)(
    "confirms before saving a click on the shown pool outside the project when assignedBy is %s",
    async (assignedBy) => {
      setChat({
        ...G1_CONTEXT,
        activePool: {
          ...G1_CONTEXT.activePool!,
          source: assignedBy === "inherited" ? "session_inherited" : "session_explicit",
        },
        sessionPool: { poolId: "g1", assignedBy, coversChildren: true },
      });
      const { container } = renderChip();
      fireEvent.click(await trigger(container));
      fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="g1"]')!);

      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
      expect(state.selectPool).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(state.selectPool).not.toHaveBeenCalled();

      fireEvent.click(await trigger(container));
      fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="g1"]')!);
      fireEvent.click(await screen.findByRole("button", { name: "Use G1" }));
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledTimes(1));
      expect(state.selectPool).toHaveBeenCalledWith("g1");
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    },
  );

  it("ignores a click on the shown pool when set by the operator, including a draft pick, and ignores Inherit while on Inherit", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="g1"]')!);
    expect(state.selectPool).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    setChat(DEFAULT_CONTEXT, { poolId: "g1", coversChildren: true });
    const draftView = renderChip(null);
    fireEvent.click(await trigger(draftView.container));
    fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="g1"]')!);
    expect(state.selectPool).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    setChat(DEFAULT_CONTEXT);
    const inheritView = renderChip();
    fireEvent.click(await trigger(inheritView.container));
    fireEvent.click((await screen.findByRole("listbox")).querySelector('[data-pool-option="inherit"]')!);
    expect(state.selectPool).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it.each([
    ["with project policy", POLICY],
    ["with null project policy", null],
  ] as const)(
    "opens the chooser with the unreadable notice, disables rows, and writes nothing when activePool is unreadable (%s)",
    async (_label, projectPoolPolicy) => {
      setChat({
        activePool: {
          id: "g1",
          name: "g1",
          source: "session_explicit",
          exists: false,
          storeUnavailableFenced: true,
          payerSummary: null,
          inheritedFallback: null,
        },
        sessionPool: { poolId: "g1", assignedBy: "operator", coversChildren: true },
        projectPoolPolicy,
      });
      const { container } = renderChip();
      fireEvent.click(await trigger(container));
      const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
      const notice = document.querySelector("[data-pool-unreadable]");
      expect(notice?.textContent).toContain("You can't change the pool until then.");
      for (const optionId of ["inherit", "default", "g1", "claude-code"]) {
        const row = list.querySelector<HTMLButtonElement>(`[data-pool-option="${optionId}"]`)!;
        expect(row.getAttribute("aria-disabled")).toBe("true");
        expect(row.className).toContain("cursor-not-allowed");
        expect(row.className).not.toContain("hover:bg-accent");
      }
      fireEvent.click(list.querySelector('[data-pool-option="inherit"]')!);
      fireEvent.click(list.querySelector('[data-pool-option="default"]')!);
      fireEvent.click(list.querySelector('[data-pool-option="claude-code"]')!);
      expect(state.selectPool).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    },
  );

  it.each([
    ["with project policy", POLICY],
    ["with null project policy", null],
  ] as const)(
    "usePoolPick writes nothing for Inherit or any pool when activePool is unreadable (%s)",
    (_label, projectPoolPolicy) => {
      const apply = vi.fn(async () => true);
      function Harness({ activePool }: { activePool: NonNullable<PoolContext["activePool"]> }) {
        const { pick, dialog } = usePoolPick({
          chatKey: null,
          readNow: null,
          pools: POOLS,
          value: "g1",
          context: {
            activePool,
            sessionPool: { poolId: "g1", assignedBy: "operator", coversChildren: true },
            projectPoolPolicy,
          },
          coversChildren: true,
          apply,
        });
        return (
          <>
            <button type="button" onClick={() => pick(null)}>
              Pick inherit
            </button>
            <button type="button" onClick={() => pick("default")}>
              Pick default
            </button>
            <button type="button" onClick={() => pick("claude-code")}>
              Pick claude-code
            </button>
            {dialog}
          </>
        );
      }

      // Case A: fenced default with exists: true
      render(
        <Harness
          activePool={{
            id: "default",
            name: "Default Pool",
            source: "default",
            exists: true,
            storeUnavailableFenced: true,
            payerSummary: null,
            inheritedFallback: null,
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Pick inherit" }));
      fireEvent.click(screen.getByRole("button", { name: "Pick default" }));
      fireEvent.click(screen.getByRole("button", { name: "Pick claude-code" }));
      expect(apply).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      cleanup();

      // Case B: __unreadable__ sentinel with exists: false
      render(
        <Harness
          activePool={{
            id: "__unreadable__",
            name: "__unreadable__",
            source: "default",
            exists: false,
            payerSummary: null,
            inheritedFallback: null,
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Pick inherit" }));
      fireEvent.click(screen.getByRole("button", { name: "Pick default" }));
      fireEvent.click(screen.getByRole("button", { name: "Pick claude-code" }));
      expect(apply).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    },
  );

  it.each([
    ["inherited", POLICY],
    ["inherited", null],
    ["agent", POLICY],
    ["agent", null],
    [null, POLICY],
    [null, null],
  ] as const)(
    "writes nothing on a click of the shown pool when activePool is unreadable (assignedBy=%s)",
    async (assignedBy, projectPoolPolicy) => {
      const activePool = {
        id: "g1",
        name: "g1",
        source: assignedBy === "inherited" ? ("session_inherited" as const) : ("session_explicit" as const),
        exists: false,
        storeUnavailableFenced: true,
        payerSummary: null,
        inheritedFallback: null,
      };
      setChat({
        activePool,
        sessionPool: { poolId: "g1", assignedBy, coversChildren: true },
        projectPoolPolicy,
      });
      const { container } = renderChip();
      fireEvent.click(await trigger(container));
      const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
      fireEvent.click(list.querySelector('[data-pool-option="g1"]')!);
      expect(state.selectPool).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      cleanup();

      const apply = vi.fn(async () => true);
      function Harness() {
        const { pick, dialog } = usePoolPick({
          chatKey: null,
          readNow: null,
          pools: POOLS,
          value: "g1",
          context: {
            activePool,
            sessionPool: { poolId: "g1", assignedBy, coversChildren: true },
            projectPoolPolicy,
          },
          coversChildren: true,
          apply,
        });
        return (
          <>
            <button type="button" onClick={() => pick("g1")}>
              Pick shown pool
            </button>
            {dialog}
          </>
        );
      }
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "Pick shown pool" }));
      expect(apply).not.toHaveBeenCalled();
      expect(screen.queryByRole("alertdialog")).toBeNull();
    },
  );

  it.each([
    ["g1", { ...DEFAULT_CONTEXT, projectPoolPolicy: null }],
    ["default", { ...G1_CONTEXT, projectPoolPolicy: null }],
    ["inherit", { ...G1_CONTEXT, projectPoolPolicy: null }],
  ])("writes nothing and says why when the project's settings are missing (pick %s)", async (option, context) => {
    setChat(context);
    const { container } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
    fireEvent.click(list.querySelector(`[data-pool-option="${option}"]`)!);

    expect(state.selectPool).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(state.toast.error.mock.calls).toEqual([[PROJECT_SETTINGS_UNREAD]]);
  });

  it("can't be opened before the chat's pool has been read, so no pick is judged on settings nobody asked for yet", async () => {
    setChat(NO_POOL_CONTEXT);
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.className).toContain("invisible");
    expect(chip.getAttribute("aria-busy")).toBe("true");
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("writes nothing on Use when the project's settings went missing while the question was open", async () => {
    const { container, rerender } = renderChip();
    fireEvent.click(await trigger(container));
    const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
    fireEvent.click(list.querySelector('[data-pool-option="g1"]')!);
    await screen.findByRole("button", { name: "Use G1" });

    setChat({ ...DEFAULT_CONTEXT, projectPoolPolicy: null });
    rerender(
      <MemoryRouter>
        <ChatPoolChip sessionKey="agent:main:aa:1" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use G1" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(state.selectPool).not.toHaveBeenCalled();
    expect(state.toast.error.mock.calls).toEqual([[PROJECT_SETTINGS_UNREAD]]);
  });

  describe("reads the rules again before it saves", () => {
    const OTHER_POLICY = { ...POLICY, projectId: "p2", projectName: "Studio", effectiveAllowedPools: ["claude-code"] };
    const choose = async (container: HTMLElement, option: string) => {
      fireEvent.click(await trigger(container));
      const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
      fireEvent.click(list.querySelector(`[data-pool-option="${option}"]`)!);
    };

    it("asks by the rules of the project the chat has moved to", async () => {
      setChat({ ...DEFAULT_CONTEXT, projectPoolPolicy: { ...POLICY, effectiveAllowedPools: ["default", "g1"] } });
      state.poolNow = { ...DEFAULT_CONTEXT, projectPoolPolicy: OTHER_POLICY };
      const { container } = renderChip();
      await choose(container, "g1");

      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("Use G1 outside Studio's allowed pools?");
      expect(dialog.querySelector('[data-pool-fact="allows"]')?.textContent).toBe("Claude Code");
      expect(state.selectPool).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Use G1" }));
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledWith("g1"));
    });

    it("asks again when the rules changed while the question was open", async () => {
      const { container } = renderChip();
      await choose(container, "g1");
      await screen.findByText("Use G1 outside Example Org's allowed pools?");

      state.poolNow = { ...DEFAULT_CONTEXT, projectPoolPolicy: OTHER_POLICY };
      fireEvent.click(screen.getByRole("button", { name: "Use G1" }));
      await screen.findByText("Use G1 outside Studio's allowed pools?");
      expect(state.selectPool).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByRole("button", { name: "Use G1" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Use G1" }));
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledTimes(1));
    });

    it.each([
      ["the project's settings", { ...G1_CONTEXT, projectPoolPolicy: null }, PROJECT_SETTINGS_UNREAD],
      [
        "the pool settings",
        { ...G1_CONTEXT, activePool: { ...G1_CONTEXT.activePool!, storeUnavailableFenced: true } },
        "The account pool settings couldn't be read, so this chat's account pool wasn't changed. Reload the page and try again.",
      ],
    ])("writes nothing and says why when %s can't be read any more", async (_what, poolNow, message) => {
      setChat(G1_CONTEXT);
      state.poolNow = poolNow;
      const { container } = renderChip();
      await choose(container, "default");
      await waitFor(() => expect(state.toast.error.mock.calls).toEqual([[message]]));
      expect(state.selectPool).not.toHaveBeenCalled();
    });

    it.each([
      ["fails", () => Promise.reject(new Error("Request timed out"))],
      ["is refused", () => Promise.resolve({ ok: false, error: { message: "unavailable" } })],
    ])("writes nothing and says the pool settings couldn't be read when the read %s", async (_how, answer) => {
      setChat(G1_CONTEXT);
      const usual = state.request.getMockImplementation()!;
      state.request.mockImplementation((method: string) => (method === "routing.test" ? answer() : usual(method)));
      const { container } = renderChip();
      await choose(container, "default");
      await waitFor(() =>
        expect(state.toast.error.mock.calls).toEqual([
          [
            "The account pool settings couldn't be read, so this chat's account pool wasn't changed. Reload the page and try again.",
          ],
        ]),
      );
      expect(state.selectPool).not.toHaveBeenCalled();
      await expect(state.holdSendUntil.mock.calls[0]?.[0]).resolves.toBe(false);
    });

    it("keeps the chat's next message back until the pick is written", async () => {
      setChat(G1_CONTEXT);
      let written: (value: boolean) => void = () => {};
      state.selectPool.mockImplementationOnce(() => new Promise<boolean>((resolve) => { written = resolve; }));
      const { container } = renderChip();
      await choose(container, "default");
      expect(state.holdSendUntil).toHaveBeenCalledTimes(1);
      const settled = vi.fn();
      void (state.holdSendUntil.mock.calls[0]![0] as Promise<boolean>).then(settled);
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledWith("default"));
      expect(settled).not.toHaveBeenCalled();
      await act(async () => written(true));
      expect(settled).toHaveBeenCalledWith(true);
    });

    it("sends no waiting message while a pick needs a yes", async () => {
      const { container } = renderChip();
      await choose(container, "g1");
      await screen.findByRole("alertdialog");
      await expect(state.holdSendUntil.mock.calls[0]?.[0]).resolves.toBe(false);
    });

    it("writes nothing when another chat was opened before the answer came", async () => {
      setChat(G1_CONTEXT);
      let answer: (value: unknown) => void = () => {};
      const read = new Promise((resolve) => {
        answer = resolve;
      });
      state.request.mockImplementation((method: string) =>
        method === "routing.test"
          ? read
          : Promise.resolve({ ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }),
      );
      const { container, rerender } = renderChip();
      await choose(container, "default");
      await waitFor(() =>
        expect(state.request).toHaveBeenCalledWith("routing.test", {
          context: { chatSessionKey: "agent:main:aa:1", projectId: "p1" },
        }),
      );
      rerender(
        <MemoryRouter>
          <ChatPoolChip sessionKey="agent:main:aa:2" />
        </MemoryRouter>,
      );
      await act(async () => {
        answer({ ok: true, payload: G1_CONTEXT });
        await read;
      });
      expect(state.selectPool).not.toHaveBeenCalled();
      await expect(state.holdSendUntil.mock.calls[0]?.[0]).resolves.toBe(false);
    });

    /** Route reads that wait, answered by the test in any order. */
    const heldReads = () => {
      const answers: Array<(value: unknown) => void> = [];
      const usual = state.request.getMockImplementation()!;
      state.request.mockImplementation((method: string) =>
        method === "routing.test" ? new Promise((resolve) => { answers.push(resolve); }) : usual(method),
      );
      return answers;
    };

    it("writes nothing and lets no waiting message go when the chat is left before the answer came", async () => {
      setChat(G1_CONTEXT);
      const answers = heldReads();
      const { container, unmount } = renderChip();
      await choose(container, "default");
      await waitFor(() => expect(answers).toHaveLength(1));
      unmount();
      answers[0]!({ ok: true, payload: G1_CONTEXT });
      await expect(state.holdSendUntil.mock.calls[0]?.[0]).resolves.toBe(false);
      expect(state.selectPool).not.toHaveBeenCalled();
    });

    it("a pick replaced by a newer one ends as the newer one does", async () => {
      setChat(G1_CONTEXT);
      const answers = heldReads();
      const { container } = renderChip();
      await choose(container, "default");
      await choose(container, "claude-code");
      await waitFor(() => expect(answers).toHaveLength(2));
      await act(async () => answers[1]!({ ok: false, error: { message: "unavailable" } }));
      await act(async () => answers[0]!({ ok: true, payload: G1_CONTEXT }));
      await expect(state.holdSendUntil.mock.calls[0]?.[0]).resolves.toBe(false);
      await expect(state.holdSendUntil.mock.calls[1]?.[0]).resolves.toBe(false);
      expect(state.selectPool).not.toHaveBeenCalled();
    });

    it("keeps a new chat's pick for its first message without a read", async () => {
      setChat({ ...G1_CONTEXT, sessionPool: null });
      const { container } = renderChip(null);
      await choose(container, "default");
      await waitFor(() => expect(state.selectPool).toHaveBeenCalledWith("default"));
      expect(state.request).not.toHaveBeenCalledWith("routing.test", expect.anything());
    });
  });

  it("offers no pool on a new chat whose pick was made before the pool settings became unreadable", async () => {
    setChat(
      { ...DEFAULT_CONTEXT, activePool: { ...DEFAULT_CONTEXT.activePool!, storeUnavailableFenced: true } },
      { poolId: "g1", coversChildren: true },
    );
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip).toHaveAccessibleName("Account pool: Account pools, Unavailable");
    fireEvent.click(chip);
    const list = await screen.findByRole("listbox", { name: "Account pool for this chat" });
    expect(document.querySelector("[data-pool-unreadable]")).toBeTruthy();
    fireEvent.click(list.querySelector('[data-pool-option="claude-code"]')!);
    fireEvent.click(list.querySelector('[data-pool-option="inherit"]')!);
    expect(state.selectPool).not.toHaveBeenCalled();
  });
});

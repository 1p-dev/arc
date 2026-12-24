/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@/gateway/accountPools";
import type { PoolContext } from "@/gateway/poolContext";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    chat: null as null | Record<string, unknown>,
    selectPool: vi.fn(async () => true),
    harnessView: { poolId: "g1", poolName: "G1", transportMode: "custom-endpoint" } as Record<string, unknown> | null,
    settingsAreas: [{ id: "chat", sections: [{ id: "account-pool" }] }] as Array<{ id: string; sections: Array<{ id: string }> }>,
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/harnessPool", () => ({
  HARNESS_POOL_METHOD: "harnesses.pool.get",
  HARNESS_POOL_POLL_MS: 15_000,
  useHarnessPool: () => ({ view: state.harnessView }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => state.chat }));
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

function setChat(poolContext: PoolContext, poolDraft: { poolId: string; coversChildren: boolean } | null = null) {
  state.chat = { poolContext, poolDraft, selectPool: state.selectPool };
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
  state.selectPool.mockClear();
  state.request.mockReset();
  state.settingsAreas = [{ id: "chat", sections: [{ id: "account-pool" }] }];
  state.request.mockImplementation(async (method: string) =>
    method === "pools.list"
      ? { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } }
      : { ok: false, error: { message: `unknown method: ${method}` } },
  );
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
    expect(state.selectPool).toHaveBeenCalledWith("default");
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
      expect(state.selectPool).toHaveBeenCalledTimes(1);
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
});

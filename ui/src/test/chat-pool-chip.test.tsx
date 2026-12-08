/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolContext } from "@/gateway/poolContext";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    chat: null as null | Record<string, unknown>,
    selectPool: vi.fn(async () => true),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/contexts/ChatModelContext", () => ({ useChatModelOptional: () => state.chat }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/chat-settings/useChatSettingsRoute", () => ({
  useChatSettingsRoute: () => ({
    available: true,
    linkTo: (address: string) => `/chat?settings=${address}`,
    linkState: {},
  }),
}));

import { ChatPoolChip } from "@/components/pools/ChatPoolChip";

// The pools of mai, by name. The project, Example Org, allows only the Default Pool.
const POOLS = [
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
  state.selectPool.mockClear();
  state.request.mockReset();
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
  it("is a quiet Default while no chat, agent or project pool is set", async () => {
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")?.textContent).toBe("Default");
    expect(chip.getAttribute("data-pool-quiet")).toBe("true");
    expect(chip.querySelector("[data-composer-pool-tag]")).toBeNull();
  });

  it("names the pool and where it came from once a pool is set on the chat", async () => {
    setChat(G1_CONTEXT);
    const { container } = renderChip();
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")?.textContent).toBe("G1");
    expect(chip.querySelector("[data-composer-pool-tag]")?.textContent).toBe("Chat");
    expect(chip.getAttribute("data-pool-quiet")).toBeNull();
  });

  it("shows a pool picked before the first message as the chat's own", async () => {
    setChat(DEFAULT_CONTEXT, { poolId: "g1", coversChildren: true });
    const { container } = renderChip(null);
    const chip = await trigger(container);
    expect(chip.querySelector("[data-composer-pool-label]")?.textContent).toBe("G1");
    expect(chip.querySelector("[data-composer-pool-tag]")?.textContent).toBe("Chat");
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
});

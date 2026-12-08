/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:aa:chat-1";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/contexts/SessionContext", () => ({ parseAgentIdFromKey: () => "main" }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import ThisChatAccountPoolPage from "@/components/chat-settings/account-pool/ThisChatAccountPoolPage";

// The pools of mai, by name. The project, Example Org, allows only the Default Pool.
const POOLS = [
  { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["a:1"], strategy: { kind: "inherit" }, accountCount: 19, readyCount: 19, payerSummary: "Default Pool (instance default accounts)" },
  { id: "g1", name: "G1", isDefault: false, accountOrder: ["anthropic:g1"], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 1, payerSummary: "G1 (g1)" },
  { id: "claude-code", name: "Claude Code", isDefault: false, accountOrder: ["x:1"], strategy: { kind: "inherit" }, accountCount: 5, readyCount: 5, payerSummary: "Claude Code (claude-code)" },
];
const POLICY = { projectId: "p1", projectName: "Example Org", defaultPoolId: null, allowedPools: [], effectiveAllowedPools: ["default"] };

/** What routing.test answers for the chat; the tests change it between reads. */
let route: Record<string, unknown>;

const onG1 = {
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
const onDefault = {
  activePool: { id: "default", name: "Default Pool", source: "default", exists: true, payerSummary: "Default Pool (instance default accounts)" },
  sessionPool: null,
  projectPoolPolicy: POLICY,
};

function patchCalls() {
  return state.request.mock.calls.filter(([method]) => method === "sessions.patch");
}

function renderPage(props: { readOnly?: boolean } = {}) {
  return render(
    <MemoryRouter>
      <ThisChatAccountPoolPage sessionKey={KEY} readOnly={props.readOnly ?? false} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  route = onG1;
  state.request.mockImplementation(async (method: string) => {
    if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
    if (method === "routing.test") return { ok: true, payload: { route: {}, ...route } };
    if (method === "sessions.patch") return { ok: true, payload: { ok: true } };
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
});
afterEach(cleanup);

describe("Chat settings > Account pool", () => {
  it("asks the runtime for this chat's route, and shows the pool in force with its source and the helpers switch", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector("[data-pool-summary-name]")?.textContent).toBe("G1"));
    expect(state.request).toHaveBeenCalledWith("routing.test", {
      context: { chatSessionKey: KEY, agentId: "main" },
    });
    expect(container.querySelector('[data-pool-chip="source"]')?.textContent).toBe("This chat");
    expect(within(container.querySelector("[data-pool-covers-children]") as HTMLElement).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Precedence: This chat → Inherited parent → Agent default → Project default → Default Pool.");
  });

  it("writes a pick inside the project at once with sessions.patch, and reads the route again", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="default"]')).toBeTruthy());
    const reads = () => state.request.mock.calls.filter(([method]) => method === "routing.test").length;
    const before = reads();
    fireEvent.click(container.querySelector('[data-pool-option="default"]')!);
    await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolId: "default" }]]));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
  });

  it("clears the chat's own pool with Inherit", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="inherit"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="inherit"]')!);
    await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolId: null }]]));
  });

  it("turns off helpers following the pool with one patch of the flag alone", async () => {
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector("[data-pool-covers-children]")).toBeTruthy());
    fireEvent.click(within(container.querySelector("[data-pool-covers-children]") as HTMLElement).getByRole("switch"));
    await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolCoversChildren: false }]]));
  });

  it("asks before a pick outside the project, and writes nothing on Cancel", async () => {
    route = onDefault;
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="g1"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(patchCalls()).toEqual([]);
  });

  it("writes the pick outside the project once Use is pressed", async () => {
    route = onDefault;
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="g1"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);
    fireEvent.click(await screen.findByRole("button", { name: "Use G1" }));
    await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolId: "g1" }]]));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("says why when the runtime refuses, and leaves the page as it was", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
      if (method === "routing.test") return { ok: true, payload: { route: {}, ...onG1 } };
      return { ok: false, error: { message: "invalid poolId" } };
    });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="default"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="default"]')!);
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith("invalid poolId"));
    expect(container.querySelector("[data-pool-summary-name]")?.textContent).toBe("G1");
  });

  it("shows a chat the person cannot write in, and changes none of it", async () => {
    const { container } = renderPage({ readOnly: true });
    await waitFor(() => expect(container.querySelector('[data-pool-option="default"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="default"]')!);
    expect(patchCalls()).toEqual([]);
  });
});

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
    expect(container.textContent).toContain(
      "Precedence: Your pick, for this chat or passed down from the chat that started it → Inherited pool, if this project allows it → Agent's pool, if this project allows it → Project's pool → Default Pool.",
    );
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

  it.each(["inherited", "agent", null] as const)(
    "saves a click on the shown allowed pool when assignedBy is %s",
    async (assignedBy) => {
      route = {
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
      };
      const { container } = renderPage();
      await waitFor(() => expect(container.querySelector('[data-pool-option="default"]')).toBeTruthy());
      fireEvent.click(container.querySelector('[data-pool-option="default"]')!);
      await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolId: "default" }]]));
      expect(document.querySelector("[data-cross-payer-dialog]")).toBeNull();
    },
  );

  it.each(["inherited", "agent", null] as const)(
    "confirms before saving a click on the shown pool outside the project when assignedBy is %s",
    async (assignedBy) => {
      route = {
        ...onG1,
        activePool: {
          ...onG1.activePool,
          source: assignedBy === "inherited" ? "session_inherited" : "session_explicit",
        },
        sessionPool: { poolId: "g1", assignedBy, coversChildren: true },
      };
      const { container } = renderPage();
      await waitFor(() => expect(container.querySelector('[data-pool-option="g1"]')).toBeTruthy());
      fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);

      const dialog = await screen.findByRole("alertdialog");
      expect(dialog.textContent).toContain("Use G1 outside Example Org's allowed pools?");
      expect(patchCalls()).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(patchCalls()).toEqual([]);

      fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);
      fireEvent.click(await screen.findByRole("button", { name: "Use G1" }));
      await waitFor(() => expect(patchCalls()).toEqual([["sessions.patch", { key: KEY, poolId: "g1" }]]));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    },
  );

  it("ignores a click on the shown pool when set by the operator, and ignores Inherit while on Inherit", async () => {
    route = onG1;
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector('[data-pool-option="g1"]')).toBeTruthy());
    fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);
    expect(patchCalls()).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    cleanup();

    route = onDefault;
    const inheritView = renderPage();
    await waitFor(() => expect(inheritView.container.querySelector('[data-pool-option="inherit"]')).toBeTruthy());
    fireEvent.click(inheritView.container.querySelector('[data-pool-option="inherit"]')!);
    expect(patchCalls()).toEqual([]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the chooser with its unreadable notice instead of saying the runtime has no pools when the pool list fails and activePool is unreadable", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") return { ok: false, error: { message: "pool store unavailable" } };
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            route: {},
            activePool: {
              id: "__unreadable__",
              name: "__unreadable__",
              source: "default",
              exists: false,
              payerSummary: null,
              inheritedFallback: null,
            },
            sessionPool: null,
            projectPoolPolicy: null,
          },
        };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });
    const { container } = renderPage();
    await waitFor(() => expect(container.querySelector("[data-pool-unreadable]")).toBeTruthy());
    expect(container.querySelector("[data-pool-unreadable]")?.textContent).toContain(
      "The account pool settings couldn't be read, so this chat is paused until that's fixed. You can't change the pool until then.",
    );
    expect(container.querySelector('[data-pool-option="inherit"]')?.getAttribute("aria-disabled")).toBe("true");
    expect(container.textContent).not.toContain("This runtime does not have account pools");
    expect(container.querySelector("[data-pool-only-default]")).toBeNull();
  });

  it.each([
    ["with project policy", POLICY],
    ["with null project policy", null],
  ] as const)(
    "disables pool rows and sends no sessions.patch when activePool is unreadable (%s)",
    async (_label, projectPoolPolicy) => {
      route = {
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
      };
      const { container } = renderPage();
      await waitFor(() => expect(container.querySelector("[data-pool-unreadable]")).toBeTruthy());
      expect(container.querySelector("[data-pool-unreadable]")?.textContent).toContain(
        "You can't change the pool until then.",
      );
      for (const optionId of ["inherit", "default", "g1", "claude-code"]) {
        const row = container.querySelector<HTMLButtonElement>(`[data-pool-option="${optionId}"]`)!;
        expect(row.getAttribute("aria-disabled")).toBe("true");
        expect(row.className).toContain("cursor-not-allowed");
        expect(row.className).not.toContain("hover:bg-accent");
      }
      fireEvent.click(container.querySelector('[data-pool-option="inherit"]')!);
      fireEvent.click(container.querySelector('[data-pool-option="default"]')!);
      fireEvent.click(container.querySelector('[data-pool-option="claude-code"]')!);
      const toggle = within(container.querySelector("[data-pool-covers-children]") as HTMLElement).getByRole("switch");
      expect(toggle).toHaveProperty("disabled", true);
      fireEvent.click(toggle);
      expect(patchCalls()).toEqual([]);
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
    "sends no sessions.patch on a click of the shown pool when activePool is unreadable (assignedBy=%s)",
    async (assignedBy, projectPoolPolicy) => {
      route = {
        activePool: {
          id: "g1",
          name: "g1",
          source: assignedBy === "inherited" ? "session_inherited" : "session_explicit",
          exists: false,
          storeUnavailableFenced: true,
          payerSummary: null,
          inheritedFallback: null,
        },
        sessionPool: { poolId: "g1", assignedBy, coversChildren: true },
        projectPoolPolicy,
      };
      const { container } = renderPage();
      await waitFor(() => expect(container.querySelector('[data-pool-option="g1"]')).toBeTruthy());
      fireEvent.click(container.querySelector('[data-pool-option="g1"]')!);
      expect(patchCalls()).toEqual([]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
    },
  );

  it("still says the runtime has no account pools on an older runtime with no activePool", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "pools.list") return { ok: false, error: { message: "unknown method: pools.list" } };
      if (method === "routing.test") return { ok: true, payload: { route: {} } };
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });
    const { container } = renderPage();
    await waitFor(() =>
      expect(container.textContent).toContain("This runtime does not have account pools"),
    );
  });
});

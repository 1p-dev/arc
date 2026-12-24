/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutingSection } from "@/components/settings/RoutingSection";
import { GatewayContext } from "@/gateway/store";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const mocks = vi.hoisted(() => ({
  models: [] as ModelChoice[],
  providers: [] as ProviderMeta[],
  refreshConnectedModels: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Main" }],
  useConnectedModels: () => ({ models: mocks.models, providers: mocks.providers }),
  refreshConnectedModels: mocks.refreshConnectedModels,
}));

vi.mock("@/gateway/accountPools", () => ({
  DEFAULT_POOL_ID: "default",
  DEFAULT_POOL_NAME: "Default Pool",
  useAccountPools: () => ({ pools: [] }),
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({
    purposes: {
      purposes: {
        judgement: { providers: [] },
      },
      auto: { routable: true },
    },
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ isOpen: false }),
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistPromptButton: ({ children }: { children?: React.ReactNode }) => <button type="button">{children}</button>,
}));

function makeGateway(
  onSetAccountPlace: (params: Record<string, unknown>) => { ok: boolean; payload?: unknown; error?: Record<string, unknown> },
) {
  const setAccountPlaceCalls: Array<Record<string, unknown>> = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "routing.get") {
      return {
        ok: true,
        payload: {
          table: { defaultOrder: [], rules: [] },
          unavailable: [],
          diagnostics: [],
          defaultRules: [],
          notRoutableModels: [],
          allowedModels: [],
          agentsMayAskOutsideRouting: false,
        },
      };
    }
    if (method === "routing.providers") {
      return { ok: true, payload: { providers: [], roles: [] } };
    }
    if (method === "providers.setAccountPlace") {
      setAccountPlaceCalls.push({ ...params });
      return onSetAccountPlace(params);
    }
    return { ok: true, payload: {} };
  });
  return {
    setAccountPlaceCalls,
    gateway: {
      status: "connected" as const,
      error: null,
      request,
      on: vi.fn(() => () => {}),
      onStatus: vi.fn(() => () => {}),
    },
  };
}

function renderRouting(gateway: ReturnType<typeof makeGateway>["gateway"]) {
  return render(
    <MemoryRouter initialEntries={["/admin/routing"]}>
      <GatewayContext.Provider value={gateway as never}>
        <RoutingSection />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.refreshConnectedModels.mockClear();
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("RoutingSection setAccountChat billing check", () => {
  it("continues past billing refusals, asks one question per refused phrase without asking-again after not_asked, and reads accounts again", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "in_your_plan",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a3", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
    ];

    const { gateway, setAccountPlaceCalls } = makeGateway((params) => {
      const id = String(params.profileId);
      const shown = params.shown;
      if (id === "anthropic:a2" && shown !== "plan_can_cost_extra") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" },
          },
        };
      }
      if (id === "anthropic:a3" && shown !== "pay_per_use") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "chat", phrase: "pay_per_use" },
          },
        };
      }
      return { ok: true, payload: { ok: true, profileId: id, kind: "chat", place: "routable", clearedAllowed: [] } };
    });

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    // First pass sends not_asked for all three accounts (a1 succeeds, a2 and a3 refused with two different phrases).
    const dialog1 = await screen.findByRole("alertdialog");
    expect(setAccountPlaceCalls).toEqual([
      { profileId: "anthropic:a1", kind: "chat", place: "routable", shown: "not_asked" },
      { profileId: "anthropic:a2", kind: "chat", place: "routable", shown: "not_asked" },
      { profileId: "anthropic:a3", kind: "chat", place: "routable", shown: "not_asked" },
    ]);
    expect(mocks.refreshConnectedModels).toHaveBeenCalledTimes(1);
    // Nothing had been asked before ("not_asked"), so the asking-again line is omitted.
    expect(dialog1.textContent).not.toContain(
      "This bills differently from what the last question said, so Arc is asking again.",
    );
    expect(within(dialog1).getByText("Plan, can cost extra")).toBeTruthy();

    // Confirm question 1 once its auto-open pause lifts -> writes only a2 with plan_can_cost_extra, then opens question 2 for a3 (Pay per use).
    const allow1 = within(dialog1).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow1).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow1);
    await waitFor(() =>
      expect(setAccountPlaceCalls).toHaveLength(4),
    );
    expect(setAccountPlaceCalls[3]).toEqual({
      profileId: "anthropic:a2",
      kind: "chat",
      place: "routable",
      shown: "plan_can_cost_extra",
    });

    const dialog2 = await waitFor(() => {
      const d = screen.getByRole("alertdialog");
      expect(within(d).getByText("Pay per use")).toBeTruthy();
      return d;
    });
    expect(dialog2.textContent).not.toContain(
      "This bills differently from what the last question said, so Arc is asking again.",
    );

    // Confirm question 2 once its auto-open pause lifts -> writes only a3 with pay_per_use.
    const allow2 = within(dialog2).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow2).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow2);
    await waitFor(() => expect(setAccountPlaceCalls).toHaveLength(5));
    expect(setAccountPlaceCalls[4]).toEqual({
      profileId: "anthropic:a3",
      kind: "chat",
      place: "routable",
      shown: "pay_per_use",
    });
  });

  it("shows the asking-again line after an earlier question and reads accounts again even when the person says No", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "pay_per_use",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "api_key", accountKind: "api", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "api_key", accountKind: "api", routable: false } as ProviderMeta,
    ];

    const { gateway, setAccountPlaceCalls } = makeGateway((params) => {
      const id = String(params.profileId);
      if (id === "anthropic:a2" && params.shown === "pay_per_use") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" },
          },
        };
      }
      return { ok: true, payload: { ok: true, profileId: id, kind: "chat", place: "routable", clearedAllowed: [] } };
    });

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    const initialDialog = await screen.findByRole("alertdialog");
    expect(initialDialog.textContent).not.toContain(
      "This bills differently from what the last question said, so Arc is asking again.",
    );
    fireEvent.click(within(initialDialog).getByRole("button", { name: "Allow for chat" }));

    // a1 succeeded, a2 refused with plan_can_cost_extra -> follow-up shows asking-again line.
    const followUp = await waitFor(() => {
      const d = screen.getByRole("alertdialog");
      expect(d.textContent).toContain(
        "This bills differently from what the last question said, so Arc is asking again.",
      );
      return d;
    });
    expect(within(followUp).getByText("Plan, can cost extra")).toBeTruthy();
    expect(mocks.refreshConnectedModels).toHaveBeenCalledTimes(1);

    // Answer No -> nothing more written, accounts were already refreshed.
    fireEvent.click(within(followUp).getByRole("button", { name: "Keep it for when I pick it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(setAccountPlaceCalls).toEqual([
      { profileId: "anthropic:a1", kind: "chat", place: "routable", shown: "pay_per_use" },
      { profileId: "anthropic:a2", kind: "chat", place: "routable", shown: "pay_per_use" },
    ]);
    expect(mocks.refreshConnectedModels).toHaveBeenCalledTimes(1);
  });

  it("stops the account loop at a non-billing error and refreshes earlier accounts", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "in_your_plan",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a3", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
    ];

    const { gateway, setAccountPlaceCalls } = makeGateway((params) => {
      if (params.profileId === "anthropic:a2") {
        return { ok: false, error: { message: "gateway unavailable" } };
      }
      return { ok: true, payload: { ok: true, profileId: params.profileId, kind: "chat", place: "routable", clearedAllowed: [] } };
    });

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Couldn't change the account's place for chat: gateway unavailable",
      ),
    );
    expect(setAccountPlaceCalls).toEqual([
      { profileId: "anthropic:a1", kind: "chat", place: "routable", shown: "not_asked" },
      { profileId: "anthropic:a2", kind: "chat", place: "routable", shown: "not_asked" },
    ]);
    expect(mocks.refreshConnectedModels).toHaveBeenCalledTimes(1);
  });

  it("appends a second follow-up refusal to the end of the queue instead of replacing an open question", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "in_your_plan",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a3", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
    ];

    let releaseA2Retry: ((res: { ok: boolean; payload?: unknown; error?: Record<string, unknown> }) => void) | null = null;
    let a2Attempts = 0;
    const setAccountPlaceCalls: Array<Record<string, unknown>> = [];
    const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "routing.get") {
        return {
          ok: true,
          payload: {
            table: { defaultOrder: [], rules: [] },
            unavailable: [],
            diagnostics: [],
            defaultRules: [],
            notRoutableModels: [],
            allowedModels: [],
            agentsMayAskOutsideRouting: false,
          },
        };
      }
      if (method === "routing.providers") {
        return { ok: true, payload: { providers: [], roles: [] } };
      }
      if (method === "providers.setAccountPlace") {
        setAccountPlaceCalls.push({ ...params });
        const id = String(params.profileId);
        if (id === "anthropic:a2") {
          a2Attempts += 1;
          if (a2Attempts === 1) {
            return {
              ok: false,
              error: {
                message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
                details: { reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" },
              },
            };
          }
          if (a2Attempts === 2) {
            return await new Promise((resolve) => {
              releaseA2Retry = resolve;
            });
          }
        }
        if (id === "anthropic:a3" && params.shown === "not_asked") {
          return {
            ok: false,
            error: {
              message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
              details: { reason: "billing_changed", kind: "chat", phrase: "pay_per_use" },
            },
          };
        }
        return { ok: true, payload: { ok: true, profileId: id, kind: "chat", place: "routable", clearedAllowed: [] } };
      }
      return { ok: true, payload: {} };
    });
    const gateway = {
      status: "connected" as const,
      error: null,
      request,
      on: vi.fn(() => () => {}),
      onStatus: vi.fn(() => () => {}),
    };

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    // Follow-up 1 (a2: Plan, can cost extra) opens, with follow-up 2 (a3: Pay per use) behind it.
    const dialog1 = await screen.findByRole("alertdialog");
    expect(within(dialog1).getByText("Plan, can cost extra")).toBeTruthy();
    const allow1 = within(dialog1).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow1).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow1);

    // Follow-up 2 (a3: Pay per use, no asking-again line) is now open while a2's retry is in flight.
    const dialog2 = await waitFor(() => {
      const d = screen.getByRole("alertdialog");
      expect(within(d).getByText("Pay per use")).toBeTruthy();
      return d;
    });
    expect(dialog2.textContent).not.toContain(
      "This bills differently from what the last question said, so Arc is asking again.",
    );

    // a2 is refused a second time while follow-up 2 is open: follow-up 2 must stay open untouched.
    await waitFor(() => expect(releaseA2Retry).not.toBeNull());
    releaseA2Retry!({
      ok: false,
      error: {
        message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
        details: { reason: "billing_changed", kind: "chat", phrase: "pay_per_use" },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const stillDialog2 = screen.getByRole("alertdialog");
    expect(stillDialog2.textContent).not.toContain(
      "This bills differently from what the last question said, so Arc is asking again.",
    );

    // Answering follow-up 2 writes a3, and only then opens a2's asking-again question.
    const allow2 = within(stillDialog2).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow2).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow2);
    const dialog3 = await waitFor(() => {
      const d = screen.getByRole("alertdialog");
      expect(d.textContent).toContain(
        "This bills differently from what the last question said, so Arc is asking again.",
      );
      return d;
    });
    const allow3 = within(dialog3).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow3).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow3);
    await waitFor(() => expect(setAccountPlaceCalls).toHaveLength(6));
    expect(setAccountPlaceCalls.slice(3)).toEqual([
      { profileId: "anthropic:a2", kind: "chat", place: "routable", shown: "plan_can_cost_extra" },
      { profileId: "anthropic:a3", kind: "chat", place: "routable", shown: "pay_per_use" },
      { profileId: "anthropic:a2", kind: "chat", place: "routable", shown: "pay_per_use" },
    ]);
  });

  it("shows the refusal sentence, keeps the account off, and refreshes accounts on an unknown billing_changed phrase on the first account", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "in_your_plan",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
    ];

    const { gateway, setAccountPlaceCalls } = makeGateway(() => ({
      ok: false,
      error: {
        message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
        details: { reason: "billing_changed", kind: "chat", phrase: "future_phrase" },
      },
    }));

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Couldn't change the account's place for chat: This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      ),
    );
    expect(setAccountPlaceCalls).toEqual([
      { profileId: "anthropic:a1", kind: "chat", place: "routable", shown: "not_asked" },
    ]);
    expect(groupSwitch).toHaveAttribute("aria-checked", "false");
    expect(mocks.refreshConnectedModels).toHaveBeenCalledTimes(1);
  });

  it("focuses No and ignores an Allow click for 500ms on an auto-opened follow-up question, leaving it open until ready", async () => {
    mocks.models = [
      {
        id: "claude-fable-5",
        name: "Claude Fable",
        provider: "anthropic",
        billing: "in_your_plan",
        routable: false,
      } as ModelChoice,
    ];
    mocks.providers = [
      { id: "anthropic:a1", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
      { id: "anthropic:a2", provider: "anthropic", source: "profile", type: "oauth", accountKind: "subscription", routable: false } as ProviderMeta,
    ];

    const { gateway, setAccountPlaceCalls } = makeGateway((params) => {
      const id = String(params.profileId);
      if (id === "anthropic:a1" && params.shown === "not_asked") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "chat", phrase: "plan_can_cost_extra" },
          },
        };
      }
      if (id === "anthropic:a2" && params.shown === "not_asked") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "chat", phrase: "pay_per_use" },
          },
        };
      }
      return { ok: true, payload: { ok: true, profileId: id, kind: "chat", place: "routable", clearedAllowed: [] } };
    });

    renderRouting(gateway);
    const groupSwitch = await screen.findByRole("switch", { name: /Use Claude for chat by itself/i });
    fireEvent.click(groupSwitch);

    // Wait for follow-up 1 (a1) to unlock, then confirm it and immediately click Allow again on follow-up 2 (a2).
    const dialog1 = await screen.findByRole("alertdialog");
    const allow1 = within(dialog1).getByRole("button", { name: "Allow for chat" });
    await waitFor(() => expect(allow1).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow1);

    const dialog2 = await waitFor(() => {
      const d = screen.getByRole("alertdialog");
      expect(within(d).getByText("Pay per use")).toBeTruthy();
      return d;
    });
    const cancel2 = within(dialog2).getByRole("button", { name: "Keep it for when I pick it" });
    const allow2 = within(dialog2).getByRole("button", { name: "Allow for chat" });
    expect(document.activeElement).toBe(cancel2);

    // Quick second click within 500ms: does nothing, keeps dialog2 open, and only a1 was written.
    fireEvent.click(allow2);
    await waitFor(() => expect(setAccountPlaceCalls).toHaveLength(3));
    expect(screen.getByRole("alertdialog")).toBe(dialog2);
    expect(setAccountPlaceCalls[2]).toEqual({
      profileId: "anthropic:a1",
      kind: "chat",
      place: "routable",
      shown: "plan_can_cost_extra",
    });

    // After 500ms, Allow works and writes a2.
    await waitFor(() => expect(allow2).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow2);
    await waitFor(() => expect(setAccountPlaceCalls).toHaveLength(4));
    expect(setAccountPlaceCalls[3]).toEqual({
      profileId: "anthropic:a2",
      kind: "chat",
      place: "routable",
      shown: "pay_per_use",
    });
  });
});

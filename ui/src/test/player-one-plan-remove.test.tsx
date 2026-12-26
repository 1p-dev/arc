/** @vitest-environment jsdom */

/**
 * Removing a Player One AI plan account on the Accounts page (A-1201-11): the runtime answers
 * `player_one_plan_remove_confirm` in its own words, the page asks once, and Remove sends the confirmed removal.
 * The mocks are those of `router-derived-accounts.test.tsx`.
 */

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playerOnePlanRemoveAskOf } from "@/gateway/playerOnePlanRemove";

type ModalProps = {
  profileId?: string;
  routerBilling?: ReactNode;
  actions?: import("@/components/provider-detail/AccountActionBar").AccountDetailActions;
};

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    modal: null as ModalProps | null,
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));
// The window stands in here: it draws the unified action bar and router billing line the page hands it.
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  return {
    ProviderDetailModal: (props: ModalProps) => {
      state.modal = props;
      return (
        <div data-test-modal>
          {props.actions ? <AccountActionBar actions={props.actions} /> : null}
          {props.routerBilling}
        </div>
      );
    },
  };
});

import { ProvidersSection } from "@/components/settings/ProvidersSection";

type Row = Record<string, unknown>;

const PLAN: Row = {
  id: "player-one-provider:plan-trial",
  provider: "player-one-provider",
  source: "profile",
  type: "api_key",
  customName: "Player One · Free trial",
  accountKind: "included",
};
const CONFIRM_TEXT =
  "Player One AI is your only AI account. Once it is removed, only a local model or this computer's own cloud login, which bills per use, can still answer, if you have one. To bring it back, choose Use this plan on the Player One Provider card.";
const PLAN_CONFIRM = { ok: false, error: { code: "player_one_plan_remove_confirm", message: CONFIRM_TEXT } };

const calls = (method: string) => state.request.mock.calls.filter(([name]) => name === method);
const rowOf = (id: string) => document.querySelector(`[data-routing-row="${id}"]`) as HTMLElement;

async function renderPage(
  onRemove: (params?: Record<string, unknown>) => unknown,
  opts: { rows?: Row[]; onDelete?: (params?: Record<string, unknown>) => unknown } = {},
) {
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: opts.rows ?? [PLAN] } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") return { ok: false, error: { message: "unknown" } };
    if (method === "onboard.auth.remove") return onRemove(params);
    if (method === "providers.delete" && opts.onDelete) return opts.onDelete(params);
    return { ok: true, payload: {} };
  });
  render(<ProvidersSection />);
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: /: details$/ })).toHaveLength((opts.rows ?? [PLAN]).length),
  );
}

async function pressRemove(id: string = PLAN.id as string): Promise<void> {
  fireEvent.click(within(rowOf(id)).getByRole("button", { name: /: details$/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
  const confirmDialog = await screen.findByRole("alertdialog");
  fireEvent.click(within(confirmDialog).getByRole("button", { name: "Disconnect" }));
}

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.modal = null;
});

afterEach(() => cleanup());

// Player One AI (A-1201-11): removing a plan account is a confirm in the runtime's words, never a refusal.
describe("removing Player One AI's plan account", () => {
  it("asks once in the runtime's words, and Remove sends the confirmed removal", async () => {
    await renderPage((params) => (params?.confirmPlayerOnePlanRemove === true ? { ok: true, payload: { ok: true } } : PLAN_CONFIRM));
    await pressRemove();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Remove Player One · Free trial?");
    expect(dialog).toHaveTextContent(CONFIRM_TEXT);
    expect(calls("onboard.auth.remove")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls("onboard.auth.remove")).toHaveLength(2));
    expect(calls("onboard.auth.remove")[1]?.[1]).toEqual({ profileId: PLAN.id, confirmPlayerOnePlanRemove: true });
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("Keep removes nothing", async () => {
    await renderPage(() => PLAN_CONFIRM);
    await pressRemove();
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("onboard.auth.remove")).toHaveLength(1);
  });

  // Trust review of #774, P3-2: a legacy `:config` connection of Player One Provider is removed through
  // providers.delete, which asks the same confirm while the connection holds plan accounts.
  it("asks before removing a :config connection that holds the plan, and Remove sends providers.delete confirmed", async () => {
    const CONFIG: Row = { id: "player-one-provider:config", provider: "player-one-provider", source: "config", type: "api_key" };
    await renderPage(() => ({ ok: true, payload: { ok: true } }), {
      rows: [CONFIG],
      onDelete: (params) => (params?.confirmPlayerOnePlanRemove === true ? { ok: true, payload: { ok: true } } : PLAN_CONFIRM),
    });
    await pressRemove(CONFIG.id as string);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(CONFIRM_TEXT);
    expect(calls("providers.delete")).toHaveLength(1);
    expect(calls("config.patch")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls("providers.delete")).toHaveLength(2));
    expect(calls("providers.delete")[1]?.[1]).toEqual({ id: "player-one-provider", confirmPlayerOnePlanRemove: true });
    await waitFor(() => expect(calls("config.patch")).toHaveLength(1));
    expect(calls("onboard.auth.remove")).toHaveLength(0);
  });

  it("reads the plan confirm and nothing else", () => {
    expect(playerOnePlanRemoveAskOf(PLAN_CONFIRM)).toEqual({ message: CONFIRM_TEXT });
    expect(playerOnePlanRemoveAskOf({ ok: true })).toBeUndefined();
    expect(playerOnePlanRemoveAskOf({ ok: false, error: { code: "onboard_auth_remove_confirm", message: "x" } })).toBeUndefined();
  });
});

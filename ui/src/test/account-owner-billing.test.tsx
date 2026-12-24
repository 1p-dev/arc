/** @vitest-environment jsdom */

/**
 * Operator-only billing setting and per-model overrides on router and custom
 * connections (A-1129-01, D-1130):
 * - AccountOwnerBilling choices (Not set / Pay per use / Flat rate / Free),
 *   D-1130 copy, per-model override drawer, and operator RPC payloads.
 * - ProvidersSection integration: mounts only on rows carrying `ownerBilling`,
 *   omits on direct non-configurable providers, refreshes state on change.
 * - Model-row surfaces: AlsoUsedAutomatically / chatModelGroups mixed-billing
 *   handling and pickerRows per-model `billing` chip + cost line.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountOwnerBilling } from "@/components/settings/owner-billing/AccountOwnerBilling";
import { AlsoUsedAutomatically } from "@/components/settings/AlsoUsedAutomatically";
import { capabilityChips, modelCostLine } from "@/components/chat/model-picker/pickerRows";
import { chatModelGroups, type ChatModelRow } from "@/lib/chatModelSwitches";
import type { OwnerBillingView } from "@/lib/ownerBilling";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["openrouter", "anthropic"], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
    startChat: vi.fn(async (_options: unknown) => undefined),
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
vi.mock("@/hooks/useStartChat", () => ({ useStartChat: () => state.startChat }));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountOwnerBilling } = await import("@/components/settings/owner-billing/AccountOwnerBilling");
  return {
    ProviderDetailModal: (props: {
      profileId?: string;
      title?: string;
      defaultName?: string;
      customName?: string;
      ownerBilling?: Parameters<typeof AccountOwnerBilling>[0]["ownerBilling"];
      providerModels?: Parameters<typeof AccountOwnerBilling>[0]["models"];
      onSetOwnerBilling?: Parameters<typeof AccountOwnerBilling>[0]["onSetConnection"];
      onSetModelOwnerBilling?: Parameters<typeof AccountOwnerBilling>[0]["onSetModel"];
      onClearModelOwnerBilling?: Parameters<typeof AccountOwnerBilling>[0]["onClearModelOverrides"];
      settingOwnerBilling?: boolean;
      settingOwnerBillingModel?: string | null;
    }) =>
      props.ownerBilling && props.profileId ? (
        <div data-test-modal>
          <AccountOwnerBilling
            profileId={props.profileId}
            accountName={props.customName ?? props.defaultName ?? props.title ?? ""}
            ownerBilling={props.ownerBilling}
            models={props.providerModels}
            busy={props.settingOwnerBilling}
            busyModel={props.settingOwnerBillingModel}
            onSetConnection={props.onSetOwnerBilling}
            onSetModel={props.onSetModelOwnerBilling}
            onClearModelOverrides={props.onClearModelOwnerBilling}
          />
        </div>
      ) : null,
  };
});
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
  formatContextWindow: () => "200k",
  getModelFitStatus: () => "fits",
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

afterEach(() => {
  cleanup();
});

describe("AccountOwnerBilling component", () => {
  const MODELS = [
    { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "openai/gpt-5", name: "GPT-5" },
  ];

  it("renders choices, D-1130 copy, and per-model effective chips (Flat rate displays In your plan)", () => {
    const onSetConnection = vi.fn();
    const onSetModel = vi.fn();
    const onClearModelOverrides = vi.fn();

    const view: OwnerBillingView = {
      configurable: true,
      default: { mode: "flat_rate", by: "operator", at: "2026-11-30T08:00:00Z" },
      models: {
        "openai/gpt-5": { mode: "pay_per_use", by: "operator", at: "2026-11-30T08:05:00Z" },
      },
    };

    const { container } = render(
      <AccountOwnerBilling
        profileId="openrouter:default"
        accountName="OpenRouter"
        ownerBilling={view}
        models={MODELS}
        onSetConnection={onSetConnection}
        onSetModel={onSetModel}
        onClearModelOverrides={onClearModelOverrides}
      />,
    );

    // D-1130 non-routing guarantee is visible.
    expect(container.querySelector("[data-owner-billing-description]")?.textContent).toContain(
      "Changing billing does not change routing or turn a disabled account back on.",
    );

    // Flat rate button is pressed; clicking Free calls onSetConnection("free").
    const flatBtn = container.querySelector('[data-owner-billing-choice="flat_rate"]') as HTMLButtonElement;
    expect(flatBtn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(container.querySelector('[data-owner-billing-choice="free"]') as HTMLButtonElement);
    expect(onSetConnection).toHaveBeenCalledWith("free");

    fireEvent.click(container.querySelector('[data-owner-billing-choice="not_set"]') as HTMLButtonElement);
    expect(onSetConnection).toHaveBeenCalledWith(null);

    // Overrides drawer opens automatically when overrides exist; Claude inherits Flat rate -> "In your plan",
    // GPT-5 overrides to Pay per use -> "Pay per use".
    const claudeRow = container.querySelector('[data-owner-billing-model="anthropic/claude-sonnet-4-6"]') as HTMLElement;
    expect(claudeRow.querySelector('[data-billing="in_your_plan"]')?.textContent).toBe("In your plan");

    const gptRow = container.querySelector('[data-owner-billing-model="openai/gpt-5"]') as HTMLElement;
    expect(gptRow.querySelector('[data-billing="pay_per_use"]')?.textContent).toBe("Pay per use");

    // Changing GPT-5 override to Free invokes onSetModel.
    const select = container.querySelector('[data-owner-billing-model-select="openai/gpt-5"]') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "free" } });
    expect(onSetModel).toHaveBeenCalledWith("openai/gpt-5", "free");

    // Resetting to connection default passes null.
    fireEvent.change(select, { target: { value: "default" } });
    expect(onSetModel).toHaveBeenCalledWith("openai/gpt-5", null);

    // Reset overrides button triggers clear callback.
    fireEvent.click(container.querySelector("[data-owner-billing-reset-models]") as HTMLButtonElement);
    expect(onClearModelOverrides).toHaveBeenCalledTimes(1);
  });
});

describe("ProvidersSection ownerBilling wiring", () => {
  beforeEach(() => {
    state.request.mockReset();
    state.toast.success.mockReset();
    state.toast.error.mockReset();
  });

  it("mounts AccountOwnerBilling only on configurable connections and sends providers.setBilling", async () => {
    let currentOwnerBilling: OwnerBillingView = { configurable: true, models: {} };
    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: "openrouter:default",
                provider: "openrouter",
                source: "profile",
                type: "api_key",
                routable: false,
                accountKind: currentOwnerBilling.default?.mode === "flat_rate" ? "subscription" : "api",
                ownerBilling: currentOwnerBilling,
              },
              {
                id: "anthropic:default",
                provider: "anthropic",
                source: "profile",
                type: "api_key",
                routable: false,
                accountKind: "api",
              },
            ],
            accountOrder: {},
          },
        };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.usedFor") {
        return { ok: true, payload: { profileId: params?.profileId, rows: [] } };
      }
      if (method === "models.list") {
        return {
          ok: true,
          payload: {
            models: [{ provider: "openrouter", id: "openai/gpt-5", name: "GPT-5" }],
          },
        };
      }
      if (method === "providers.setBilling") {
        currentOwnerBilling = {
          configurable: true,
          default: params?.mode
            ? { mode: params.mode as "flat_rate", by: "operator", at: "2026-11-30T08:10:00Z" }
            : undefined,
          models: {},
        };
        return { ok: true, payload: { profileId: params?.profileId, ownerBilling: currentOwnerBilling } };
      }
      return { ok: true, payload: {} };
    });

    const { container } = render(<ProvidersSection />);

    // Open the configurable router account's modal: owner billing lives inside the unified window.
    await waitFor(() => expect(container.querySelector('[data-routing-row="openrouter:default"]')).toBeTruthy());
    fireEvent.click(
      within(container.querySelector('[data-routing-row="openrouter:default"]') as HTMLElement).getByRole("button", {
        name: /: details$/,
      }),
    );

    await waitFor(() => {
      expect(container.querySelector('[data-owner-billing="openrouter:default"]')).toBeTruthy();
    });
    // Direct non-configurable provider gets no owner-billing control.
    expect(container.querySelector('[data-owner-billing="anthropic:default"]')).toBeNull();

    const routerControl = container.querySelector('[data-owner-billing="openrouter:default"]') as HTMLElement;
    fireEvent.click(routerControl.querySelector('[data-owner-billing-choice="flat_rate"]') as HTMLButtonElement);

    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("providers.setBilling", {
        profileId: "openrouter:default",
        mode: "flat_rate",
      });
    });
  });
});

describe("AlsoUsedAutomatically and chatModelGroups per-model billing", () => {
  const SWITCHES = { allowed: new Set<string>(), blocked: new Set<string>() };

  it("marks mixed-billing groups accurately and shows per-model chips", () => {
    const models: ChatModelRow[] = [
      { provider: "openrouter", id: "claude-sonnet", name: "Claude Sonnet", billing: "in_your_plan" },
      { provider: "openrouter", id: "gpt-5", name: "GPT-5", billing: "pay_per_use" },
    ];
    const accounts = [{ id: "openrouter:default", provider: "openrouter", source: "profile" as const, routable: true }];

    const groups = chatModelGroups(models, { accounts, switches: SWITCHES });
    expect(groups).toHaveLength(1);
    expect(groups[0].mixedBilling).toBe(true);
    expect(groups[0].billing).toBeUndefined();
    expect(groups[0].canBill).toBe(true);

    const { container } = render(
      <AlsoUsedAutomatically
        models={models}
        accounts={accounts}
        defaultOrderKeys={new Set()}
        switches={SWITCHES}
        onSetSwitch={async () => true}
        onSetAccountChat={async () => true}
      />,
    );

    expect(container.querySelector('[data-billing="mixed"]')?.textContent).toBe("Mixed billing");
    const claudeRow = container.querySelector('[data-chat-model="openrouter/claude-sonnet"]') as HTMLElement;
    const gptRow = container.querySelector('[data-chat-model="openrouter/gpt-5"]') as HTMLElement;
    expect(within(claudeRow).getByText("In your plan")).toBeTruthy();
    expect(within(gptRow).getByText("Pay per use")).toBeTruthy();
  });

  it("does not ask for billing confirmation when a mixed group has only Flat rate and Free models", async () => {
    const onSetAccountChat = vi.fn(async () => true);
    const models: ChatModelRow[] = [
      { provider: "cliproxy", id: "claude-sonnet", name: "Claude Sonnet", billing: "in_your_plan" },
      { provider: "cliproxy", id: "qwen-free", name: "Qwen Free", billing: "free" },
    ];
    const accounts = [{ id: "cliproxy:default", provider: "cliproxy", source: "profile" as const, routable: false }];

    const groups = chatModelGroups(models, { accounts, switches: SWITCHES });
    expect(groups[0].mixedBilling).toBe(true);
    expect(groups[0].canBill).toBe(false);

    render(
      <AlsoUsedAutomatically
        models={models}
        accounts={accounts}
        defaultOrderKeys={new Set()}
        switches={SWITCHES}
        onSetSwitch={async () => true}
        onSetAccountChat={onSetAccountChat}
      />,
    );

    const accountSwitch = screen.getByRole("switch", { name: /Use .* for chat by itself/i });
    fireEvent.click(accountSwitch);

    await waitFor(() => {
      expect(onSetAccountChat).toHaveBeenCalledWith("cliproxy", true, { shown: "not_asked" });
    });
  });
});

describe("pickerRows per-model billing", () => {
  it("renders per-model billing chips and cost lines, overriding accountKind", () => {
    const flatModel = {
      provider: "openrouter",
      id: "claude-sonnet",
      name: "Claude Sonnet",
      billing: "in_your_plan",
      cost: { input: 3, output: 15 },
    };
    const freeModel = {
      provider: "openrouter",
      id: "qwen-free",
      name: "Qwen Free",
      billing: "free",
      cost: { input: 1, output: 2 },
    };
    const payModel = {
      provider: "openrouter",
      id: "gpt-5",
      name: "GPT-5",
      billing: "pay_per_use",
      cost: { input: 2.5, output: 10 },
    };
    const legacyModel = {
      provider: "anthropic",
      id: "claude-opus",
      name: "Claude Opus",
      cost: { input: 15, output: 75 },
    };

    expect(capabilityChips(flatModel, "api")[0]).toMatchObject({
      key: "billing",
      label: "In your plan",
      tone: "neutral",
    });
    expect(modelCostLine(flatModel, "api")).toBe("In your plan");

    expect(capabilityChips(freeModel, "api")[0]).toMatchObject({
      key: "billing",
      label: "Free",
      tone: "neutral",
    });
    expect(modelCostLine(freeModel, "api")).toBe("Free");

    expect(capabilityChips(payModel, "subscription")[0]).toMatchObject({
      key: "billing",
      label: "Pay per use",
      tone: "warn",
    });
    expect(modelCostLine(payModel, "subscription")).toBe("$2.50 in · $10.00 out per 1M tokens");

    // Legacy row without `billing` preserves `accountKind` behaviour.
    expect(capabilityChips(legacyModel, "subscription")[0]).toMatchObject({
      key: "account",
      label: "Subscription",
      tone: "neutral",
    });
    expect(modelCostLine(legacyModel, "subscription")).toBe("Included in your subscription");
  });
});

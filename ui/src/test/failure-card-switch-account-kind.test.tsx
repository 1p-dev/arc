/** @vitest-environment jsdom */

// A failed run's card offers "Switch model" chips, one per other provider. Each
// chip says what kind of account it would switch to ("API", "Subscription" or
// "Included"), so an escape from a failed model never lands on an API key
// unseen. Fixture providers and models only.

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, fixtureProviderAccount } from "@/test/helpers/models";

const METERED = fixtureModel("api-flagship");
const ALWAYS = fixtureModel("always-default");

const state = vi.hoisted(() => ({
  gateway: {
    status: "disconnected",
    request: vi.fn(),
    on: vi.fn(() => vi.fn()),
    onStatus: vi.fn(() => vi.fn()),
  },
  models: [] as unknown[],
  providers: [] as unknown[],
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway, useFeatures: () => null }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: state.models, providers: state.providers, loading: false }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { ChatModelProvider } from "@/contexts/ChatModelContext";

function row(provider: string) {
  const account = fixtureProviderAccount(provider);
  return {
    provider,
    source: "profile",
    type: "api_key",
    ...(account ? { catalogueAccount: account } : {}),
    catalogueBilling: account?.plan === "always" ? { perToken: false, plan: true } : { perToken: true, plan: false },
  };
}

afterEach(() => cleanup());

describe("the failure card's Switch model chips", () => {
  it("name each target's account kind", () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    const chip = (name: string) => screen.getByTitle(`Switch to ${name}`);
    expect(chip(METERED.name).querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(chip(ALWAYS.name).querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });

  it("never offers a model served only by accounts switched off in Arc or otherwise unpickable (T-1210)", () => {
    const offInArc = {
      ...ALWAYS,
      off: true,
      verdict: {
        automatic: false,
        pickable: false,
        enabled: false,
        canBill: false,
        billingPhrase: "in_your_plan" as const,
        reason: "not_used_in_arc" as const,
        explanation: "Switched off in Arc.",
      },
    };
    const modelFailure = {
      reason: "no_usable_account",
      title: "No model is selected",
      message: "No model is available for chat right now.",
      attempts: [],
      availableProviders: [],
    };
    state.models = [offInArc];
    state.providers = [row(ALWAYS.provider)];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard
            system={{
              type: "auth",
              severity: "error",
              data: { rawError: modelFailure.message, modelFailure },
            }}
            text={`⚠️ ${modelFailure.title}. ${modelFailure.message}`}
          />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByTitle(`Switch to ${ALWAYS.name}`)).toBeNull();
    expect(screen.queryByText(/Switch model:/)).toBeNull();

    cleanup();
    const unpickable = {
      ...METERED,
      verdict: {
        automatic: false,
        pickable: false,
        enabled: true,
        canBill: true,
        billingPhrase: "pay_per_use" as const,
        reason: "account_disabled" as const,
        explanation: "Disabled.",
      },
    };
    state.models = [offInArc, unpickable];
    state.providers = [row(ALWAYS.provider), row(METERED.provider)];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByTitle(`Switch to ${ALWAYS.name}`)).toBeNull();
    expect(screen.queryByTitle(`Switch to ${METERED.name}`)).toBeNull();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
  });

  it("never contradicts a 'No model provider is connected' card with Switch model chips and keeps the way to Accounts (T-1212)", () => {
    const noProviderFailure = {
      reason: "auth",
      title: "No model provider is connected",
      message: "Connect a model provider on the Accounts page.",
      action: { label: "Open Accounts", path: "/admin/accounts" },
      attempts: [],
      availableProviders: [],
    };

    // Case 1: Models connected right after the failure row was written — card must NOT contradict itself with Switch model.
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard
            system={{
              type: "auth",
              severity: "error",
              data: { rawError: "No model to run on: no model provider is connected", modelFailure: noProviderFailure },
            }}
            text="⚠️ No model provider is connected. Connect a model provider on the Accounts page."
          />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("No AI account is connected")).toBeInTheDocument();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(screen.queryByText(/Adjust/)).toBeNull();
    expect(screen.getByRole("link", { name: "Connect an account" })).toHaveAttribute("href", "/admin/accounts");

    // Case 2: Real "no provider" failure later in normal use (zero connected models) still shows the way to Accounts.
    cleanup();
    state.models = [];
    state.providers = [];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard
            system={{
              type: "auth",
              severity: "error",
              data: { rawError: "No model to run on: no model provider is connected", modelFailure: noProviderFailure },
            }}
            text="⚠️ No model provider is connected. Connect a model provider on the Accounts page."
          />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("No AI account is connected")).toBeInTheDocument();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(screen.getByRole("link", { name: "Connect an account" })).toHaveAttribute("href", "/admin/accounts");
  });

  it.each([
    ["an approval that is missing", "Approval for this computer is missing. Nothing was started."],
    ["words a provider's error uses", "The models this chat can use are temporarily unavailable. Nothing was started."],
  ])("shows a refused chat start's reason only, for %s, and offers as before without the mark", (_name, reason) => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    const card = (data: Record<string, unknown>) => (
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard system={{ type: "api-error", severity: "error", data }} text={reason} />
        </ChatModelProvider>
      </MemoryRouter>
    );

    const { container } = render(card({ rawError: reason, runId: "run-1", startRefused: true }));
    expect(container.textContent).toBe(reason);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();

    cleanup();
    render(card({ rawError: reason, runId: "run-1" }));
    expect(screen.getByText(/Switch model:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "model routing" })).toBeInTheDocument();
  });
});

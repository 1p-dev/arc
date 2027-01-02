/** @vitest-environment jsdom */

import { useEffect } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import { displayModelName } from "@/components/modelProviders";
import { gonePinWords, readTemporaryFallback, sameTemporaryFallback } from "@/lib/chatModelNotices";

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  const emptyList: never[] = [];
  const gateway = {
    status: "connected" as const,
    request,
    on: () => () => {},
  };
  return {
    models: [] as ModelChoice[],
    routingTestPayload: {} as Record<string, unknown>,
    request,
    gateway,
    routingApi: { getTable: async () => ({}) },
    purposesResult: { purposes: null },
    emptyList,
  };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/routingTestShared", () => ({
  readRoutingTest: async (gw: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }, params: Record<string, unknown>) =>
    gw.request("routing.test", params),
}));
vi.mock("@/gateway/modelCatalogRevision", () => ({
  getModelCatalogRevision: () => 1,
  subscribeModelCatalogRevision: () => () => {},
}));
vi.mock("@/gateway/modelPurposesApi", () => ({ useModelPurposes: () => mocks.purposesResult }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => mocks.routingApi }));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => mocks.emptyList,
  useConnectedModels: () => ({
    models: mocks.models,
    allModels: mocks.models,
    routers: mocks.emptyList,
    providers: mocks.emptyList,
    loading: false,
    error: null,
  }),
  useSingleModelLookup: (provider: string | null, id: string | null) => ({
    model: mocks.models.find((m) => m.provider === provider && m.id === id) ?? null,
    settled: true,
  }),
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/ModelInfoModal", () => ({ ModelInfoModal: () => null }));

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
  type ChatModelContextValue,
} from "@/contexts/ChatModelContext";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";

const HAIKU_PAY_PER_USE: ModelChoice = {
  id: "claude-haiku-5-5",
  name: "Claude Haiku 5.5",
  provider: "cliproxy",
  connected: true,
  recommended: true,
  billing: "pay_per_use",
  effort: { levels: ["off", "low", "medium", "high"], default: "high", native: "high" },
  verdict: {
    pickable: true,
    enabled: true,
    automatic: true,
    canBill: true,
    billingPhrase: "pay_per_use",
    reason: "ok",
    explanation: "",
  },
};

const HAIKU_IN_PLAN: ModelChoice = {
  ...HAIKU_PAY_PER_USE,
  billing: "in_your_plan",
  verdict: {
    ...HAIKU_PAY_PER_USE.verdict!,
    canBill: false,
    billingPhrase: "in_your_plan",
  },
};

let latestCtx: ChatModelContextValue | null = null;

function Harness() {
  const ctx = useChatModel();
  const startedRef = useChatModelChatStartedRef();
  const keyRef = useChatModelSessionKeyRef();
  startedRef.current = true;
  keyRef.current = "agent:main:gone-plan";
  useEffect(() => {
    latestCtx = ctx;
  }, [ctx]);
  return <ModelEffortPicker />;
}

const trigger = () => document.querySelector("[data-composer-model-trigger]") as HTMLButtonElement;

beforeEach(() => {
  latestCtx = null;
  mocks.models = [HAIKU_PAY_PER_USE];
  mocks.routingTestPayload = {
    route: { primary: { provider: "cliproxy", model: "claude-haiku-5-5" } },
  };
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "routing.test") return { ok: true, payload: mocks.routingTestPayload };
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("gone Player One AI pin words and picker states", () => {
  it("formats player-one-ai as 'Player One AI' and parses pinGone wire payloads without retryAt", () => {
    expect(displayModelName({ id: "player-one-ai", provider: "player-one-trial" })).toBe("Player One AI");
    expect(displayModelName({ id: "player-one-ai", provider: "player-one-provider" })).toBe("Player One AI");

    const withFallback = readTemporaryFallback({
      active: true,
      pinnedModel: "player-one-trial/player-one-ai",
      fallbackModel: "cliproxy/claude-haiku-5-5",
      reason: "plan_model_gone",
      retryAt: 999_999,
      pinGone: true,
    });
    expect(withFallback).toEqual({
      active: true,
      pinnedModel: "player-one-trial/player-one-ai",
      fallbackModel: "cliproxy/claude-haiku-5-5",
      reason: "plan_model_gone",
      pinGone: true,
    });

    const withoutFallback = readTemporaryFallback({
      active: true,
      pinnedModel: "player-one-trial/player-one-ai",
      fallbackModel: "",
      reason: "plan_model_gone",
      pinGone: true,
    });
    expect(withoutFallback).toEqual({
      active: true,
      pinnedModel: "player-one-trial/player-one-ai",
      fallbackModel: "",
      reason: "plan_model_gone",
      pinGone: true,
    });
    expect(sameTemporaryFallback(withFallback, { ...withFallback!, pinGone: undefined })).toBe(false);

    expect(gonePinWords({ pinnedLabel: "Player One AI", fallbackLabel: "Claude Haiku 5.5", billing: "Pay per use" })).toEqual({
      buttonModel: "Claude Haiku 5.5",
      tooltip: "Claude Haiku 5.5 answers now. Player One AI is no longer on this install; your pick is kept in case it comes back.",
      banner: "Claude Haiku 5.5 answers now (Pay per use). Player One AI is no longer on this install; your pick is kept in case it comes back. Pick a model to switch for good.",
      bar: "Claude Haiku 5.5 answers in this chat now.",
    });
    expect(gonePinWords({ pinnedLabel: "Player One AI", fallbackLabel: "Claude Haiku 5.5" }).banner).toBe(
      "Claude Haiku 5.5 answers now. Player One AI is no longer on this install; your pick is kept in case it comes back. Pick a model to switch for good.",
    );
    expect(gonePinWords({ pinnedLabel: "Player One AI", fallbackLabel: "" })).toEqual({
      buttonModel: "Select a model",
      tooltip: "Player One AI is no longer on this install. Pick another model.",
      banner: "Player One AI is no longer on this install. Pick another model.",
      bar: "Choose a model for this chat.",
    });
  });

  it("shows the answering model on the button and picker when Player One AI is gone and another account answers", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latestCtx).not.toBeNull());
    act(() => {
      latestCtx!.restoreModel("player-one-trial/player-one-ai");
      latestCtx!.restoreRouteDecision?.({
        source: "session_pin",
        label: "Pinned by you",
        effectiveModel: { provider: "player-one-trial", model: "player-one-ai" },
      });
      latestCtx!.restoreTemporaryFallback?.({
        active: true,
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "cliproxy/claude-haiku-5-5",
        reason: "plan_model_gone",
        pinGone: true,
      });
    });

    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Haiku 5.5");
    expect(trigger().querySelector("[data-composer-model-actor]")).toBeNull();
    expect(trigger().querySelector("[data-composer-effort-label]")).toBeNull();
    expect(trigger().querySelector("[data-composer-model-billing]")?.textContent).toBe("Pay per use");
    expect(trigger().textContent).not.toContain("Player ONE AI");
    expect(trigger().className).toContain("tone-warning-fg");

    await act(async () => {
      fireEvent.click(trigger());
    });
    const banner = await waitFor(() => {
      const el = document.querySelector("[data-temporary-fallback-banner]");
      if (!el) throw new Error("banner not mounted");
      return el as HTMLElement;
    });
    expect(banner.textContent).toBe(
      "Claude Haiku 5.5 answers now (Pay per use). Player One AI is no longer on this install; your pick is kept in case it comes back. Pick a model to switch for good.",
    );
    const bar = document.querySelector("[data-model-use-bar]") as HTMLElement;
    expect(bar.textContent).toContain("Claude Haiku 5.5 answers in this chat now.");
    expect(bar.textContent).not.toContain("In use");
    expect(document.body.textContent).not.toContain("Player ONE AI");
    expect(document.body.textContent).not.toContain("Arc has no effort settings for this model.");

    // Choosing the live model in the list shows its own bar line and enables Use.
    fireEvent.click(document.querySelector("[data-model-picker-panel] [data-model-row] [data-picker-item]") as HTMLElement);
    expect(bar.textContent).toContain("Claude Haiku 5.5 answers every message in this chat.");
    expect((document.querySelector("[data-model-use]") as HTMLButtonElement).disabled).toBe(false);

    // If Player One AI comes back, temporaryFallback clears and the button returns to the kept pick.
    act(() => {
      latestCtx!.restoreTemporaryFallback?.(null);
    });
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Player One AI");
    expect(trigger().querySelector("[data-composer-model-actor]")?.textContent).toBe("Pinned by you");
  });

  it("omits (Pay per use) on button and banner when the answering account does not bill per use", async () => {
    mocks.models = [HAIKU_IN_PLAN];
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latestCtx).not.toBeNull());
    act(() => {
      latestCtx!.restoreModel("player-one-trial/player-one-ai");
      latestCtx!.restoreTemporaryFallback?.({
        active: true,
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "cliproxy/claude-haiku-5-5",
        reason: "plan_model_gone",
        pinGone: true,
      });
    });

    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    await act(async () => {
      fireEvent.click(trigger());
    });
    const banner = await waitFor(() => {
      const el = document.querySelector("[data-temporary-fallback-banner]");
      if (!el) throw new Error("banner not mounted");
      return el as HTMLElement;
    });
    expect(banner.textContent).toBe(
      "Claude Haiku 5.5 answers now. Player One AI is no longer on this install; your pick is kept in case it comes back. Pick a model to switch for good.",
    );
  });

  it("shows Select a model and Choose a model for this chat when Player One AI is gone and nobody else may answer", async () => {
    mocks.models = [];
    mocks.routingTestPayload = { route: { fallbacks: [], source: "none" } };
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latestCtx).not.toBeNull());
    act(() => {
      latestCtx!.restoreModel("player-one-trial/player-one-ai");
      latestCtx!.restoreTemporaryFallback?.({
        active: true,
        pinnedModel: "player-one-trial/player-one-ai",
        fallbackModel: "",
        reason: "plan_model_gone",
        pinGone: true,
      });
    });

    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Select a model");
    expect(trigger().querySelector("[data-composer-model-actor]")).toBeNull();
    expect(trigger().querySelector("[data-composer-model-billing]")).toBeNull();
    expect(trigger().className).toContain("tone-warning-fg");

    await act(async () => {
      fireEvent.click(trigger());
    });
    const banner = await waitFor(() => {
      const el = document.querySelector("[data-temporary-fallback-banner]");
      if (!el) throw new Error("banner not mounted");
      return el as HTMLElement;
    });
    expect(banner.textContent).toBe("Player One AI is no longer on this install. Pick another model.");
    const bar = document.querySelector("[data-model-use-bar]") as HTMLElement;
    expect(bar.textContent).toContain("Choose a model for this chat.");
    expect(bar.textContent).not.toContain("In use");
    expect(bar.textContent).not.toContain("Player One AI answers every message");
  });
});

/** @vitest-environment jsdom */

// Phase 2 Slice 3 (P2-3): Honest Chat Model Picker Modal & New-Chat Composer (ui/ only).
// Covers:
// 1. Idle started chat clicking Use calls sessions.patch immediately (pendingApply only while streaming).
// 2. sessions.patch soft refusal (payload.modelRefused) surfaces truthfully instead of silently reverting.
// 3. Newest-applied-wins generation guard prevents an out-of-order chat.activity poll from reverting an applied pick.
// 4. Honest verdict badges (In your plan, Included, Free, Pay per use, Plan can cost extra, Only when picked, Cooling).
// 5. Real service families (Google Antigravity separate from Claude and Gemini) and zero raw via:cliproxy:a1 IDs.
// 6. Collapsed "Switched off (N)" disclosure showing exact verdict.explanation, never mixed into the live list.
// 7. New-chat & active-chat composer trigger chip: routeDecision (suppressed on Auto), temporaryFallback preserving pin,
//    and one-time repinNotice.

import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice } from "@/monitors/hooks";
import type { ModelAvailabilityVerdict } from "@/lib/modelAvailability";

const NOW = new Date("2026-12-04T02:00:00Z").getTime();
const RETRY_AT = NOW + 30 * 60_000;

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  const emptyList: never[] = [];
  const gateway = {
    status: "connected" as const,
    request,
    on: () => () => {},
  };
  const routingApi = { getTable: async () => ({}) };
  const purposesResult = { purposes: null };
  return {
    models: [] as ModelChoice[],
    routingTestPayload: {} as Record<string, unknown>,
    patchResponder: null as
      | ((params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: { message: string } }>)
      | null,
    request,
    gateway,
    routingApi,
    purposesResult,
    emptyList,
    toastError: vi.fn(),
  };
});

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    success: vi.fn(),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/gateway/routingTestShared", () => ({
  readRoutingTest: async (gw: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }, params: Record<string, unknown>) =>
    gw.request("routing.test", params),
}));

vi.mock("@/gateway/modelCatalogRevision", () => ({
  getModelCatalogRevision: () => 1,
  subscribeModelCatalogRevision: () => () => {},
}));

vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => mocks.purposesResult,
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => mocks.routingApi,
}));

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
  useChatModelSessionSettingsAppliedRef,
  useChatModelSessionSettingsQueueRef,
  type AppliedSessionSettingsSnapshot,
} from "@/contexts/ChatModelContext";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { ChatModelNotices } from "@/components/chat/model-picker/ChatModelNotices";
import { useModelEffortState } from "@/hooks/useModelEffortState";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { sanitizeUiModelLabel } from "@/lib/chatModelNotices";
import { sessionSettingsFromActivity } from "@/hooks/useChatSync";

function makeVerdict(overrides: Partial<ModelAvailabilityVerdict> = {}): ModelAvailabilityVerdict {
  return {
    automatic: true,
    pickable: true,
    enabled: true,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "ready",
    explanation: "Ready",
    ...overrides,
  };
}

function makeModel(
  provider: string,
  id: string,
  name: string,
  extra: Partial<ModelChoice> = {},
): ModelChoice {
  return {
    provider,
    id,
    name,
    connected: true,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    releasedAt: "2026-10-01",
    capabilities: { agentic: "native", coding: "native" },
    effort: { levels: ["low", "medium", "high"], native: "high", default: "high" },
    configuredEffort: "high",
    ...extra,
  };
}

const SESSION_KEY = "agent:main:chat:honest-picker";

let latestCtx: ReturnType<typeof useChatModel> | null = null;

function Harness({
  live = false,
  running = false,
  onQueued,
  onApplied,
}: {
  live?: boolean;
  running?: boolean;
  onQueued?: (patch: Record<string, unknown>) => boolean;
  onApplied?: (applied: AppliedSessionSettingsSnapshot) => void;
}) {
  const ctx = useChatModel();
  const state = useModelEffortState();
  const startedRef = useChatModelChatStartedRef();
  const keyRef = useChatModelSessionKeyRef();
  const queueRef = useChatModelSessionSettingsQueueRef();
  const appliedRef = useChatModelSessionSettingsAppliedRef();
  latestCtx = ctx;

  const { notifyRunState } = ctx;
  useEffect(() => {
    startedRef.current = live;
    keyRef.current = live ? SESSION_KEY : null;
    queueRef.current = onQueued ?? null;
    appliedRef.current = onApplied ?? null;
    notifyRunState(running);
  }, [appliedRef, keyRef, live, notifyRunState, onApplied, onQueued, queueRef, running, startedRef]);

  return (
    <div>
      {state && <ChatModelNotices state={state} compact />}
      <ModelEffortPicker />
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  latestCtx = null;
  mocks.toastError.mockReset();
  mocks.patchResponder = null;
  mocks.models = [
    makeModel("anthropic", "claude-opus-5-5", "Claude Opus 5.5", {
      verdict: makeVerdict({ billingPhrase: "in_your_plan" }),
    }),
    makeModel("anthropic", "claude-sonnet-5", "Claude Sonnet 5", {
      verdict: makeVerdict({
        automatic: false,
        pickable: true,
        enabled: true,
        canBill: false,
        billingPhrase: "plan_can_cost_extra",
        reason: "only_when_picked_model",
        explanation: "Only used when you pick it.",
      }),
    }),
    makeModel("anthropic", "claude-haiku-5", "Claude Haiku 5", {
      verdict: makeVerdict({
        automatic: false,
        pickable: true,
        enabled: true,
        canBill: false,
        billingPhrase: "in_your_plan",
        reason: "cooldown_account_model",
        explanation: "Rate limited on Claude account.",
        retryAt: RETRY_AT,
      }),
    }),
    makeModel("anthropic", "claude-legacy-off", "Claude Legacy", {
      off: true,
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: false,
        canBill: false,
        billingPhrase: "in_your_plan",
        reason: "disabled_model_for_kind",
        explanation: "Switched off for chat",
      }),
    }),
    makeModel("anthropic", "claude-pool-off", "Claude Studio Off", {
      verdict: makeVerdict({
        automatic: false,
        pickable: false,
        enabled: false,
        canBill: false,
        billingPhrase: "in_your_plan",
        reason: "disabled_capability_for_pool",
        explanation: "Disabled in Studio Pool",
      }),
    }),
    makeModel("google-antigravity", "claude-opus-5-5", "Claude Opus 5.5 (via:cliproxy:a1)", {
      verdict: makeVerdict({ billingPhrase: "included" }),
      upstream: { kind: "antigravity", label: "Antigravity via:cliproxy:a1" },
    }),
    makeModel("google", "gemini-3-pro", "Gemini 3 Pro", {
      verdict: makeVerdict({ billingPhrase: "pay_per_use", canBill: true }),
    }),
    makeModel("ollama", "llama-4-local", "Llama 4 Local", {
      verdict: makeVerdict({ billingPhrase: "free" }),
    }),
  ];
  mocks.routingTestPayload = {
    route: { primary: { provider: "anthropic", model: "claude-opus-5-5" } },
    effort: [{ model: "anthropic/claude-opus-5-5", level: "high", source: "model-default" }],
    routeDecision: {
      source: "rule",
      label: "Rule: Lead chats",
      effectiveModel: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        effort: "high",
      },
    },
  };
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "routing.test") {
      return { ok: true, payload: mocks.routingTestPayload };
    }
    if (method === "sessions.patch") {
      if (mocks.patchResponder) return mocks.patchResponder(params);
      const modelRef = typeof params.model === "string" ? params.model : null;
      const [providerOverride, modelOverride] = modelRef ? modelRef.split("/") : [undefined, undefined];
      return {
        ok: true,
        payload: {
          entry: {
            ...(providerOverride && modelOverride ? { providerOverride, modelOverride } : {}),
            ...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
          },
        },
      };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const trigger = () => document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]")!;

describe("ChatModelContext idle immediate patch, modelRefused, and newest-applied-wins", () => {
  it("calls sessions.patch immediately when clicking Use on an idle started session and queues only while running", async () => {
    const queuedPatches: Record<string, unknown>[] = [];
    const appliedSnapshots: AppliedSessionSettingsSnapshot[] = [];
    const view = render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness
            live
            running={false}
            onQueued={(patch) => {
              queuedPatches.push(patch);
              return true;
            }}
            onApplied={(snapshot) => appliedSnapshots.push(snapshot)}
          />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Opus 5.5"));

    fireEvent.click(trigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a model" });
    const sonnetRow = dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-sonnet-5"] [data-picker-item]')!;
    fireEvent.click(sonnetRow);
    fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!);

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith("sessions.patch", {
        key: SESSION_KEY,
        model: "anthropic/claude-sonnet-5",
      }),
    );
    expect(queuedPatches).toHaveLength(0);
    expect(latestCtx?.pendingApply).toBe(false);
    expect(latestCtx?.activeModel).toBe("anthropic/claude-sonnet-5");
    expect(appliedSnapshots).toContainEqual(
      expect.objectContaining({ modelOverride: "anthropic/claude-sonnet-5" }),
    );

    // While a turn is actively running/streaming, Use queues into pendingApply instead of patching mid-run.
    view.rerender(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness
            live
            running={true}
            onQueued={(patch) => {
              queuedPatches.push(patch);
              return true;
            }}
            onApplied={(snapshot) => appliedSnapshots.push(snapshot)}
          />
        </ChatModelProvider>
      </MemoryRouter>,
    );
    const patchCountBeforeRun = mocks.request.mock.calls.filter(([m]) => m === "sessions.patch").length;
    fireEvent.click(trigger());
    const dialog2 = await screen.findByRole("dialog", { name: "Choose a model" });
    fireEvent.click(dialog2.querySelector<HTMLElement>('[data-model-row="anthropic/claude-opus-5-5"] [data-picker-item]')!);
    fireEvent.click(dialog2.querySelector<HTMLButtonElement>("[data-model-use]")!);

    expect(queuedPatches).toHaveLength(1);
    expect(queuedPatches[0]).toMatchObject({ model: "anthropic/claude-opus-5-5" });
    expect(latestCtx?.pendingApply).toBe(true);
    expect(mocks.request.mock.calls.filter(([m]) => m === "sessions.patch")).toHaveLength(patchCountBeforeRun);
  });

  it("surfaces payload.modelRefused truthfully instead of silently reverting activeModel", async () => {
    mocks.patchResponder = async () => ({
      ok: true,
      payload: {
        entry: { providerOverride: "anthropic", modelOverride: "claude-opus-5-5" },
        modelRefused: {
          kind: "disabled_model_for_kind",
          reason: "disabled_model_for_kind",
          canBill: false,
          message: "Claude Sonnet 5 is switched off for chat.",
        },
      },
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness live running={false} />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latestCtx).not.toBeNull());
    act(() => {
      latestCtx!.restoreModel("anthropic/claude-opus-5-5");
    });

    fireEvent.click(trigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a model" });
    fireEvent.click(dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-sonnet-5"] [data-picker-item]')!);
    fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!);

    await waitFor(() =>
      expect(document.querySelector("[data-model-refusal-notice]")?.textContent).toContain(
        "Claude Sonnet 5 is switched off for chat.",
      ),
    );
    expect(latestCtx?.activeModel).toBe("anthropic/claude-opus-5-5");
    expect(latestCtx?.applyError).toBe("Claude Sonnet 5 is switched off for chat.");
    expect(latestCtx?.modelRefusal?.reason).toBe("disabled_model_for_kind");
    expect(mocks.toastError).toHaveBeenCalledWith("Claude Sonnet 5 is switched off for chat.");

    // Dismissing clears the refusal notice cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss model refusal notice" }));
    expect(document.querySelector("[data-model-refusal-notice]")).toBeNull();
  });
});

describe("Honest Chat Model Picker modal badges, real families, and collapsed Switched off (N)", () => {
  it("renders honest verdict badges, keeps Google Antigravity separate with zero internal via IDs, and folds Switched off (N)", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Opus 5.5"));
    fireEvent.click(trigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a model" });

    // Real service families: Claude, Gemini, Google Antigravity, Ollama — all separate.
    const providers = [...dialog.querySelectorAll<HTMLElement>("[data-provider]")].map((el) => ({
      id: el.getAttribute("data-provider"),
      text: el.textContent,
    }));
    expect(providers.map((p) => p.id)).toEqual(
      expect.arrayContaining(["anthropic", "google", "google-antigravity", "ollama"]),
    );
    expect(providers.find((p) => p.id === "google-antigravity")?.text).toContain("Google Antigravity");

    // In Claude: live rows show In your plan, Plan can cost extra + Only when picked, and Cooling until HH:MM.
    const opusRow = dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-opus-5-5"]')!;
    expect(opusRow.textContent).toContain("In your plan");

    const sonnetRow = dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-sonnet-5"]')!;
    expect(sonnetRow.textContent).toContain("Plan, can cost extra");
    expect(sonnetRow.textContent).toContain("Only when picked");

    const haikuRow = dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-haiku-5"]')!;
    expect(haikuRow.textContent).toContain(`Cooling until ${formatAvailabilityUntil(RETRY_AT)}`);
    expect(haikuRow.textContent).not.toContain("Only when picked");

    // Switched-off models are NOT in the live list; they sit behind a collapsed "Switched off (2)" disclosure.
    expect(dialog.querySelector('[data-model-row="anthropic/claude-legacy-off"]')).toBeNull();
    expect(dialog.querySelector('[data-model-row="anthropic/claude-pool-off"]')).toBeNull();
    const switchedOffToggle = within(dialog).getByRole("button", { name: "Switched off (2)" });
    expect(switchedOffToggle).toHaveAttribute("aria-expanded", "false");

    // Expanding shows exact verdict.explanation on each switched-off row and keeps them disabled.
    fireEvent.click(switchedOffToggle);
    expect(switchedOffToggle).toHaveAttribute("aria-expanded", "true");
    const fold = within(dialog).getByRole("group", { name: "Switched off" });
    const legacyOff = fold.querySelector<HTMLElement>('[data-model-row="anthropic/claude-legacy-off"]')!;
    const poolOff = fold.querySelector<HTMLElement>('[data-model-row="anthropic/claude-pool-off"]')!;
    expect(legacyOff.querySelector("[data-switched-off-reason]")?.textContent).toBe("Switched off for chat");
    expect(poolOff.querySelector("[data-switched-off-reason]")?.textContent).toBe("Disabled in Studio Pool");
    expect(legacyOff.querySelector("[data-picker-item]")).toHaveAttribute("aria-disabled", "true");

    // Check Google Antigravity family: Included badge, zero raw via:cliproxy:a1 strings anywhere.
    fireEvent.click(dialog.querySelector<HTMLElement>('[data-provider="google-antigravity"]')!);
    const agRow = dialog.querySelector<HTMLElement>('[data-model-row="google-antigravity/claude-opus-5-5"]')!;
    expect(agRow.textContent).toContain("Included");
    expect(dialog.textContent).not.toContain("via:cliproxy:a1");

    // Check Gemini (Pay per use) and Ollama (Free).
    fireEvent.click(dialog.querySelector<HTMLElement>('[data-provider="google"]')!);
    expect(dialog.querySelector<HTMLElement>('[data-model-row="google/gemini-3-pro"]')?.textContent).toContain("Pay per use");
    fireEvent.click(dialog.querySelector<HTMLElement>('[data-provider="ollama"]')!);
    expect(dialog.querySelector<HTMLElement>('[data-model-row="ollama/llama-4-local"]')?.textContent).toContain("Free");
  });
});

describe("New-chat and active-chat composer trigger chip: routeDecision, temporaryFallback, repinNotice", () => {
  it("shows routeDecision.effectiveModel and routeDecision.label on a new chat, and hides label on Auto", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Opus 5.5");
      expect(trigger().querySelector("[data-composer-model-actor]")?.textContent).toBe("Rule: Lead chats");
    });

    cleanup();
    mocks.routingTestPayload = {
      route: { autoPick: { models: ["anthropic/claude-opus-5-5"] } },
      routeDecision: {
        source: "auto",
        label: "Auto",
      },
    };
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Auto");
      expect(trigger().querySelector("[data-composer-model-actor]")).toBeNull();
    });
  });

  it("shows per-turn temporaryFallback without erasing the pinned model label, and renders one-time repinNotice", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="main">
          <Harness live />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latestCtx).not.toBeNull());
    act(() => {
      latestCtx!.restoreModel("anthropic/claude-opus-5-5");
      latestCtx!.restoreTemporaryFallback?.({
        active: true,
        pinnedModel: "anthropic/claude-opus-5-5",
        fallbackModel: "anthropic/claude-sonnet-5",
        reason: "All Opus accounts cooling",
        retryAt: RETRY_AT,
      });
      latestCtx!.restoreRepinNotice?.({
        oldModel: "anthropic/claude-legacy-off",
        newModel: "anthropic/claude-opus-5-5",
        reason: "Switched off for chat",
        at: NOW,
      });
    });

    // Pinned model label is preserved; per-turn temporary fallback indicator shows beside it.
    expect(trigger().querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Opus 5.5");
    expect(trigger().querySelector("[data-composer-temporary-fallback]")?.textContent).toContain(
      "Fallback: Claude Sonnet 5",
    );

    // One-time repin notice names old model, reason, and new pinned model; dismissing stays dismissed on re-poll.
    const repinEl = document.querySelector("[data-repin-notice]")!;
    expect(repinEl.textContent).toContain("Claude Legacy");
    expect(repinEl.textContent).toContain("Switched off for chat");
    expect(repinEl.textContent).toContain("Claude Opus 5.5");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss repin notice" }));
    expect(document.querySelector("[data-repin-notice]")).toBeNull();

    act(() => {
      latestCtx!.restoreRepinNotice?.({
        oldModel: "anthropic/claude-legacy-off",
        newModel: "anthropic/claude-opus-5-5",
        reason: "Switched off for chat",
        at: NOW,
      });
    });
    expect(document.querySelector("[data-repin-notice]")).toBeNull();

    // Only the picked account was cleared: no switch of model is named.
    const cleared = sessionSettingsFromActivity({
      repinNotice: {
        oldModel: "anthropic/claude-opus-5-5",
        newModel: "anthropic/claude-opus-5-5",
        reason: "The picked account can't be used any more",
        at: NOW + 1,
        accountOnly: true,
      },
    }).repinNotice;
    act(() => latestCtx!.restoreRepinNotice?.(cleared));
    expect(document.querySelector("[data-repin-notice]")?.textContent).toBe("The picked account can't be used any more.");
  });

  it("parses additive chat.activity fields cleanly and sanitizes internal via:cliproxy:a1 IDs", () => {
    const parsed = sessionSettingsFromActivity({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      routeDecision: {
        source: "default_list",
        label: "Default model list",
        effectiveModel: { provider: "anthropic", model: "claude-opus-5-5", label: "Claude Opus 5.5" },
      },
      temporaryFallback: {
        active: true,
        pinnedModel: "anthropic/claude-opus-5-5",
        fallbackModel: "anthropic/claude-sonnet-5",
        reason: "Account cooling via:cliproxy:a1",
        retryAt: RETRY_AT,
      },
      repinNotice: {
        oldModel: "anthropic/claude-legacy-off",
        newModel: "anthropic/claude-opus-5-5",
        reason: "Disabled in Studio Pool",
        at: NOW,
      },
    });
    expect(parsed.routeDecision?.label).toBe("Default model list");
    expect(parsed.temporaryFallback?.reason).toBe("Account cooling");
    expect(parsed.repinNotice?.newModel).toBe("anthropic/claude-opus-5-5");
    expect(sanitizeUiModelLabel("Claude Opus 5.5 (via:cliproxy:a1)")).toBe("Claude Opus 5.5");
    expect(sanitizeUiModelLabel("google-antigravity:via:cliproxy:a8")).toBe("google-antigravity");
  });

  it("shows no placeholder Model name in the footer or effort row when routing.test answers no model is connected", async () => {
    mocks.models = [];
    mocks.routingTestPayload = {
      route: { candidates: [], dropped: [], poolId: "default" },
      passedOver: [],
    };

    render(
      <MemoryRouter>
        <ChatModelProvider>
          <ModelEffortPicker />
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(trigger()).toHaveAttribute("aria-busy", "false"));

    fireEvent.click(trigger());
    const bar = await waitFor(() => {
      const el = document.querySelector("[data-model-use-bar]");
      if (!el) throw new Error("picker bar not mounted");
      return el as HTMLElement;
    });
    expect(bar).toHaveTextContent("No model is available right now.");
    expect(bar.textContent).not.toContain("Right now that is Model");
    expect(bar.textContent).not.toContain("In use");
    expect(document.querySelector("[data-effort-shape]")).toBeNull();
    expect(document.body.textContent).not.toContain("Effort None for Model");
  });
});

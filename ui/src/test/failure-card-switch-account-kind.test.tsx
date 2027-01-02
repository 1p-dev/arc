/** @vitest-environment jsdom */

// A failed run's card offers "Switch model" chips, one per other provider. Each
// chip says what kind of account it would switch to ("API", "Subscription" or
// "Included"), so an escape from a failed model never lands on an API key
// unseen. Fixture providers and models only.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardActionSessionContext } from "@/components/assistant-ui/thread/contexts";
import { clearSessionIndexReadCache, getCachedSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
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
  agents: [] as unknown[],
  connectedPoolCalls: [] as Array<string | null | undefined>,
  connectedOptsCalls: [] as Array<{ autoFetch?: boolean; poolId?: string | null } | undefined>,
  chatModelOverride: null as Record<string, unknown> | null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status }),
  useFeatures: () => null,
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => state.agents,
  useConnectedModels: (opts?: { autoFetch?: boolean; poolId?: string | null }) => {
    state.connectedPoolCalls.push(opts?.poolId);
    state.connectedOptsCalls.push(opts);
    return { models: state.models, providers: state.providers, loading: false };
  },
}));
vi.mock("@/contexts/ChatModelContext", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/contexts/ChatModelContext")>();
  return {
    ...real,
    useChatModelOptional: () => state.chatModelOverride ?? real.useChatModelOptional(),
  };
});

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

const ANSWERED_DEFAULT_CHAT = {
  agentId: "main",
  routedModel: null,
  selectModel: vi.fn(),
  poolRouteFailed: false,
  poolContextOutdated: false,
  poolDraft: null,
  poolContext: {
    activePool: { id: "default", name: "Default Pool", source: "default", exists: true, payerSummary: null, inheritedFallback: null },
    sessionPool: null,
    projectPoolPolicy: null,
  },
};

const ARC_SESSION_KEY = "agent:main:aa:chat-1";

function answerArcChat(sessionKey = ARC_SESSION_KEY) {
  state.gateway.status = "connected";
  state.gateway.request.mockImplementation((method: string) =>
    Promise.resolve(
      method === "session_index.get"
        ? { ok: true, payload: { session: { sessionKey } } }
        : { ok: true, payload: {} },
    ),
  );
  return sessionKey;
}

async function waitForRowCached(sessionKey = ARC_SESSION_KEY) {
  await waitFor(() => expect(getCachedSessionIndexEntry(state.gateway as never, sessionKey)).not.toBeNull());
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  cleanup();
  clearSessionIndexReadCache(state.gateway as never);
  state.gateway.status = "disconnected";
  state.gateway.request.mockReset();
  state.agents = [];
  state.connectedPoolCalls.length = 0;
  state.connectedOptsCalls.length = 0;
  state.chatModelOverride = null;
});

describe("the failure card's Switch model chips", () => {
  it("name each target's account kind", async () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
    answerArcChat();
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <ChatModelProvider agentId="main">
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </ChatModelProvider>
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    const meteredChip = await screen.findByTitle(`Switch to ${METERED.name}`);
    const alwaysChip = await screen.findByTitle(`Switch to ${ALWAYS.name}`);
    expect(meteredChip.querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(alwaysChip.querySelector("[data-account-kind]")?.textContent).toBe("Subscription");
  });

  it("never offers a model served only by accounts switched off in Arc or otherwise unpickable", async () => {
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
    answerArcChat();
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
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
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
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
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
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <ChatModelProvider agentId="main">
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </ChatModelProvider>
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
    expect(screen.queryByTitle(`Switch to ${ALWAYS.name}`)).toBeNull();
    expect(screen.queryByTitle(`Switch to ${METERED.name}`)).toBeNull();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
  });

  it("never contradicts a 'No model provider is connected' card with Switch model chips and keeps the way to Accounts", async () => {
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
    answerArcChat();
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
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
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
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    // NoAnswerNotice renders directly without mounting ErrorBubbleCard (no session_index.get).
    await flushMicrotasks();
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
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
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
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await flushMicrotasks();
    expect(screen.getByText("No AI account is connected")).toBeInTheDocument();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(screen.getByRole("link", { name: "Connect an account" })).toHaveAttribute("href", "/admin/accounts");
  });

  it.each([
    ["an approval that is missing", "Approval for this computer is missing. Nothing was started."],
    ["words a provider's error uses", "The models this chat can use are temporarily unavailable. Nothing was started."],
  ])("shows a refused chat start's reason only, for %s, and offers as before without the mark", async (_name, reason) => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    answerArcChat();
    const card = (data: Record<string, unknown>) => (
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <ChatModelProvider agentId="main">
            <SystemNoticeCard system={{ type: "api-error", severity: "error", data }} text={reason} />
          </ChatModelProvider>
        </CardActionSessionContext.Provider>
      </MemoryRouter>
    );

    const { container } = render(card({ rawError: reason, runId: "run-1", startRefused: true }));
    await waitForRowCached();
    expect(container.textContent).toBe(reason);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();

    cleanup();
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
    render(card({ rawError: reason, runId: "run-1" }));
    expect(await screen.findByText(/Switch model:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "model routing" })).toBeInTheDocument();
  });

  it.each([
    ["in_your_plan", { kind: "Subscription", billing: null }, "api-key-only"],
    ["included", { kind: "Included", billing: null }, "api-key-only"],
    ["free", { kind: null, billing: null }, "api-key-only"],
    ["pay_per_use", { kind: "API", billing: null }, "plan-and-key"],
    ["plan_can_cost_extra", { kind: null, billing: "Plan, can cost extra" }, "api-key-only"],
    ["future_unknown_billing", { kind: null, billing: null }, "plan-and-key"],
  ] as const)(
    "uses the runtime serving account (servedBy billing=%s) instead of the provider row (%s)",
    async (billing, expected, providerSetup) => {
      state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
      answerArcChat();
      const target = {
        ...ALWAYS,
        servedBy: {
          profileId: `${ALWAYS.provider}:served`,
          label: "Serving account",
          billing: billing as never,
        },
      };
      state.models = [target];
      state.providers =
        providerSetup === "plan-and-key"
          ? [
              { ...row(ALWAYS.provider), id: `${ALWAYS.provider}:plan`, accountKind: "subscription" as const },
              { ...row(METERED.provider), provider: ALWAYS.provider, id: `${ALWAYS.provider}:key`, accountKind: "api" as const },
            ]
          : [{ ...row(METERED.provider), provider: ALWAYS.provider, id: `${ALWAYS.provider}:key`, accountKind: "api" as const }];

      render(
        <MemoryRouter>
          <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
            <ChatModelProvider agentId="main">
              <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
            </ChatModelProvider>
          </CardActionSessionContext.Provider>
        </MemoryRouter>,
      );

      const chip = await screen.findByTitle(`Switch to ${ALWAYS.name}`);
      const kindEl = chip.querySelector("[data-account-kind]");
      const billingEl = chip.querySelector("[data-billing]");
      if (expected.kind === null) {
        expect(kindEl).toBeNull();
      } else {
        expect(kindEl?.textContent).toBe(expected.kind);
      }
      if (expected.billing === null) {
        expect(billingEl).toBeNull();
      } else {
        expect(billingEl?.textContent).toBe(expected.billing);
      }
    },
  );

  it("never offers a model carrying a servingRefusal as a Switch model target", async () => {
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;
    answerArcChat();
    const refused = {
      ...ALWAYS,
      servingRefusal: {
        code: "only_when_picked" as const,
        message: "Your plan is switched off in Arc. The remaining key is used for chat only when you pick it.",
        placedLabel: "My plan",
        keptOutLabel: "My API key",
      },
    };
    state.models = [refused];
    state.providers = [row(ALWAYS.provider)];
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <ChatModelProvider agentId="main">
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </ChatModelProvider>
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
    expect(screen.queryByTitle(`Switch to ${ALWAYS.name}`)).toBeNull();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
  });

  it("asks useConnectedModels for the chat's active pool and hides Switch model chips when the pool can't be read or was deleted", async () => {
    state.models = [METERED];
    state.providers = [row(METERED.provider)];
    answerArcChat();
    state.chatModelOverride = {
      routedModel: null,
      selectModel: vi.fn(),
      poolRouteFailed: false,
      poolContext: {
        activePool: { id: "work", name: "Work Pool", isDefault: false, source: "session_explicit", exists: true },
      },
    };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    expect(await screen.findByTitle(`Switch to ${METERED.name}`)).toBeInTheDocument();
    expect(state.connectedPoolCalls).toContain("work");

    for (const unusable of [
      { poolRouteFailed: true, poolContext: { activePool: null } },
      {
        poolRouteFailed: false,
        poolContext: {
          activePool: { id: "gone", name: "gone", isDefault: false, source: "session_explicit", exists: false },
        },
      },
      {
        poolRouteFailed: false,
        poolContext: {
          activePool: {
            id: "work",
            name: "Work Pool",
            isDefault: false,
            source: "session_explicit",
            exists: false,
            storeUnavailableFenced: true,
          },
        },
      },
    ]) {
      cleanup();
      state.chatModelOverride = { routedModel: null, selectModel: vi.fn(), ...unusable };
      render(
        <MemoryRouter>
          <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </CardActionSessionContext.Provider>
        </MemoryRouter>,
      );
      await waitForRowCached();
      expect(screen.queryByText(/Switch model:/)).toBeNull();
    }
  });

  it("prefers a waiting poolDraft over activePool and judges usability on that same pool", async () => {
    state.models = [METERED];
    state.providers = [row(METERED.provider)];
    answerArcChat();
    // Waiting pick "studio" overrides activePool "default".
    state.chatModelOverride = {
      ...ANSWERED_DEFAULT_CHAT,
      poolDraft: { poolId: "studio", coversChildren: true },
    };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    expect(await screen.findByTitle(`Switch to ${METERED.name}`)).toBeInTheDocument();
    expect(state.connectedPoolCalls).toContain("studio");
    expect(state.connectedPoolCalls).not.toContain("default");

    // Waiting pick "studio" stays usable even when the previous activePool ("gone") was deleted.
    cleanup();
    state.connectedPoolCalls.length = 0;
    state.chatModelOverride = {
      ...ANSWERED_DEFAULT_CHAT,
      poolDraft: { poolId: "studio", coversChildren: true },
      poolContext: {
        activePool: { id: "gone", name: "gone", source: "session_explicit", exists: false, payerSummary: null, inheritedFallback: null },
        sessionPool: null,
        projectPoolPolicy: null,
      },
    };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    expect(await screen.findByTitle(`Switch to ${METERED.name}`)).toBeInTheDocument();
    expect(state.connectedPoolCalls).toContain("studio");

    // Waiting pick pointing to the same deleted pool, or when the pool store is unreadable, hides chips.
    for (const draftCase of [
      {
        poolDraft: { poolId: "gone", coversChildren: true },
        poolContext: {
          activePool: { id: "gone", name: "gone", source: "session_explicit", exists: false, payerSummary: null, inheritedFallback: null },
          sessionPool: null,
          projectPoolPolicy: null,
        },
      },
      {
        poolDraft: { poolId: "studio", coversChildren: true },
        poolContext: {
          activePool: {
            id: "default",
            name: "Default Pool",
            source: "default",
            exists: true,
            storeUnavailableFenced: true,
            payerSummary: null,
            inheritedFallback: null,
          },
          sessionPool: null,
          projectPoolPolicy: null,
        },
      },
      {
        poolDraft: { poolId: "studio", coversChildren: true },
        poolContext: {
          activePool: {
            id: "__unreadable__",
            name: "Account pools",
            source: "default",
            exists: false,
            storeUnavailableFenced: true,
            payerSummary: null,
            inheritedFallback: null,
          },
          sessionPool: null,
          projectPoolPolicy: null,
        },
      },
    ]) {
      cleanup();
      state.chatModelOverride = { ...ANSWERED_DEFAULT_CHAT, ...draftCase };
      render(
        <MemoryRouter>
          <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </CardActionSessionContext.Provider>
        </MemoryRouter>,
      );
      await waitForRowCached();
      expect(screen.queryByText(/Switch model:/)).toBeNull();
    }
  });

  it("hides Switch model chips before the chat's route has answered (no draft, no activePool) or while outdated", async () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    // Session row answered as on Arc, while routing.test has not answered yet -> no draft, no activePool -> no chips.
    state.gateway.status = "connected";
    state.gateway.request.mockImplementation((method: string) =>
      method === "session_index.get"
        ? Promise.resolve({ ok: true, payload: { session: { sessionKey: ARC_SESSION_KEY } } })
        : new Promise(() => {}),
    );
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <ChatModelProvider agentId="main">
            <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
          </ChatModelProvider>
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
    expect(screen.queryByText(/Switch model:/)).toBeNull();

    // Missing activePool with no agentId also hides chips rather than defaulting to Default Pool.
    cleanup();
    state.chatModelOverride = {
      ...ANSWERED_DEFAULT_CHAT,
      agentId: undefined,
      poolContext: { activePool: null, sessionPool: null, projectPoolPolicy: null },
    };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
    expect(screen.queryByText(/Switch model:/)).toBeNull();

    cleanup();
    state.chatModelOverride = { ...ANSWERED_DEFAULT_CHAT, poolContextOutdated: true };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value={ARC_SESSION_KEY}>
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
  });

  it("never shows Arc's Switch model payer chips on a harness chat (determined by useIsHarnessChat, not key spelling)", async () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;

    // 1) Ordinary key whose session record names a harness -> harness chat -> no Switch model chips.
    state.gateway.status = "connected";
    state.gateway.request.mockResolvedValue({
      ok: true,
      payload: { session: { sessionKey: "agent:dina:aa:one", harness: "claude" } },
    });
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:dina:aa:one">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitForRowCached("agent:dina:aa:one");
    expect(state.gateway.request).toHaveBeenCalledWith("session_index.get", { sessionKey: "agent:dina:aa:one" });
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);

    // 2) Harness agent on an :acp: key (roster says executionKind: "acp") -> harness chat -> no chips.
    cleanup();
    state.connectedOptsCalls.length = 0;
    state.gateway.status = "disconnected";
    state.agents = [{ id: "robin", executionKind: "acp" }];
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:robin:acp:two">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);

    // 3) Same harness agent running on Arc (ordinary key, answered row with no harness) -> normal Arc chips show.
    cleanup();
    state.connectedOptsCalls.length = 0;
    state.gateway.request.mockReset();
    state.gateway.status = "connected";
    state.gateway.request.mockResolvedValue({
      ok: true,
      payload: { session: { sessionKey: "agent:robin:aa:three" } },
    });
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:robin:aa:three">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/Switch model:/)).toBeInTheDocument());
    expect(state.gateway.request).toHaveBeenCalledWith("session_index.get", { sessionKey: "agent:robin:aa:three" });
    expect(state.connectedOptsCalls).toContainEqual({ poolId: "default" });
  });

  it("hides Switch model chips and skips connected-models autoFetch with no session key, while the chat row is unread, or after a failed read", async () => {
    state.models = [METERED, ALWAYS];
    state.providers = [row(METERED.provider), row(ALWAYS.provider)];
    state.chatModelOverride = ANSWERED_DEFAULT_CHAT;

    // 0) No session key (e.g. an ended read-only harness chat where CardActionSessionContext is null) -> no chips, no autoFetch.
    render(
      <MemoryRouter>
        <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);

    // 1) Row read still in flight -> unknown place -> no chips and no autoFetch; shows once answered on Arc.
    cleanup();
    state.connectedOptsCalls.length = 0;
    state.gateway.status = "connected";
    let resolveRow: (value: unknown) => void = () => {};
    state.gateway.request.mockImplementation((method: string) =>
      method === "session_index.get"
        ? new Promise((resolve) => {
            resolveRow = resolve;
          })
        : Promise.resolve({ ok: true, payload: {} }),
    );
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:dina:aa:unread">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("session_index.get", { sessionKey: "agent:dina:aa:unread" }),
    );
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);

    await act(async () => {
      resolveRow({ ok: true, payload: { session: { sessionKey: "agent:dina:aa:unread" } } });
    });
    await waitFor(() => expect(screen.getByText(/Switch model:/)).toBeInTheDocument());
    expect(state.connectedOptsCalls).toContainEqual({ poolId: "default" });

    // 2) Row read answered ok: false -> still unknown -> no chips and no autoFetch.
    cleanup();
    clearSessionIndexReadCache(state.gateway as never);
    state.connectedOptsCalls.length = 0;
    state.gateway.request.mockReset();
    state.gateway.status = "connected";
    state.gateway.request.mockResolvedValue({ ok: false, error: { message: "store unavailable" } });
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:dina:aa:failed">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("session_index.get", { sessionKey: "agent:dina:aa:failed" }),
    );
    await flushMicrotasks();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);

    // 3) Row read rejected -> still unknown -> no chips and no autoFetch.
    cleanup();
    clearSessionIndexReadCache(state.gateway as never);
    state.connectedOptsCalls.length = 0;
    state.gateway.request.mockReset();
    state.gateway.status = "connected";
    state.gateway.request.mockRejectedValue(new Error("network down"));
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:dina:aa:threw">
          <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text="429 rate limit exceeded" />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("session_index.get", { sessionKey: "agent:dina:aa:threw" }),
    );
    await flushMicrotasks();
    expect(screen.queryByText(/Switch model:/)).toBeNull();
    expect(state.connectedOptsCalls.every((opts) => opts?.autoFetch === false)).toBe(true);
  });
});

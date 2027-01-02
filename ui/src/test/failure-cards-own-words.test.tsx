/** @vitest-environment jsdom */

// Three failures that no account, provider or model can fix: the card shows the runtime's own title and words, and
// neither the providers' header nor "Switch model". Fixture providers and models only.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CardActionSessionContext } from "@/components/assistant-ui/thread/contexts";
import { clearSessionIndexReadCache, getCachedSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { fixtureModel } from "@/test/helpers/models";

const CHAT_KEY = "agent:main:aa:chat-1";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn((method: string) =>
      Promise.resolve(
        method === "session_index.get"
          ? { ok: true, payload: { session: { sessionKey: "agent:main:aa:chat-1" } } }
          : { ok: true, payload: {} },
      ),
    ),
    on: vi.fn(() => vi.fn()),
    onStatus: vi.fn(() => vi.fn()),
  },
  models: [] as unknown[],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: state.models, providers: [], loading: false }),
}));
vi.mock("@/contexts/ChatModelContext", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/contexts/ChatModelContext")>();
  return {
    ...real,
    useChatModelOptional: () => {
      const ctx = real.useChatModelOptional();
      if (!ctx) return null;
      return {
        ...ctx,
        poolContext: {
          ...ctx.poolContext,
          activePool: {
            id: "default",
            name: "Default Pool",
            source: "default" as const,
            exists: true,
            payerSummary: null,
            inheritedFallback: null,
          },
        },
      };
    },
  };
});

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { ChatModelProvider } from "@/contexts/ChatModelContext";

const NOT_ACCEPTING =
  "It can't take new messages right now. Nothing is wrong with the model or the account. Your message is kept. Arc will answer it when it is running again.";

function draw(type: string, reason: string, title: string, message: string, path = "/") {
  state.models = [fixtureModel("api-flagship"), fixtureModel("always-default")];
  const modelFailure = {
    reason,
    title,
    message,
    action: { label: "Back to the chat", path },
    attempts: [{ provider: "sample-provider", model: "sample-model", error: "the raw error", reason }],
    availableProviders: [],
    trace: [{ ref: "sample-provider/sample-model", outcome: "skipped", reason }],
    why: "Why: the walk's own account.",
    errors: [{ ref: "sample-provider/sample-model", text: "sample-provider/sample-model: a reason", cause: true }],
    remedy: "What you can do: pick another model.",
  };
  return render(
    <MemoryRouter>
      <CardActionSessionContext.Provider value={CHAT_KEY}>
        <ChatModelProvider agentId="main">
          <SystemNoticeCard
            system={{ type, severity: "error", data: { rawError: "All models failed (1)", modelFailure } }}
            text={`⚠️ ${title}. ${message}`}
          />
        </ChatModelProvider>
      </CardActionSessionContext.Provider>
    </MemoryRouter>,
  );
}

async function waitForChatRow() {
  await waitFor(() => expect(getCachedSessionIndexEntry(state.gateway as never, CHAT_KEY)).not.toBeNull());
}

function expectOwnWordsOnly(title: string, message: string) {
  expect(screen.getByText(title)).toBeInTheDocument();
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(screen.queryByText("Arc is working")).toBeNull();
  expect(screen.queryByText("Arc Routing")).toBeNull();
  expect(screen.queryByText(/Switch model:/)).toBeNull();
  // The walk's advice always ends in "pick another model".
  expect(screen.queryByRole("button", { name: "Why am I seeing this?" })).toBeNull();
}

afterEach(() => {
  cleanup();
  clearSessionIndexReadCache(state.gateway as never);
  state.gateway.request.mockClear();
});

describe("a failure that no account or model can fix", () => {
  it("says the provider rejected the conversation, and offers no other model", async () => {
    const title = "The provider rejected this conversation";
    const message = "A message in this thread is malformed, so the provider refused the request. Start a new chat.";
    draw("api-error", "format", title, message);
    await waitForChatRow();
    expectOwnWordsOnly(title, message);
  });

  it("says the instance is misconfigured, in the runtime's words", async () => {
    const title = "This instance is misconfigured";
    const message = "The sample command was not found. No provider was contacted, so no model or account is at fault.";
    draw("api-error", "invalid_config", title, message);
    await waitForChatRow();
    expectOwnWordsOnly(title, message);
  });

  it("says that the fault is Arc's own, in the runtime's words", async () => {
    const title = "Arc couldn't finish this message";
    const message = "This is a fault in Arc itself, not in your model or account, and neither was paused for it.";
    draw("api-error", "own_fault", title, message);
    await waitForChatRow();
    expectOwnWordsOnly(title, message);
  });

  it.each(["Arc is restarting", "Arc is stopping", "Arc can't take new messages right now"])(
    "says %s, and not that a response was cut short",
    (title) => {
      // gateway-restart with modelFailure renders SystemNoticeStrip directly (never mounts ErrorBubbleCard / session_index.get).
      draw("gateway-restart", "gateway_restarting", title, NOT_ACCEPTING);
      expectOwnWordsOnly(title, NOT_ACCEPTING);
      expect(screen.queryByText(/mid-response/)).toBeNull();
    },
  );

  it("keeps the header, the explainer and Switch model where another model can help", async () => {
    // A chat too long for its models: a failure no account could answer has a card of its own (no-answer-notice.test.tsx).
    const message = "Compact the conversation, or choose a model with a larger context window.";
    draw("context-overflow", "context_too_small", "Conversation does not fit the configured models", message, "/admin/models");
    await waitForChatRow();
    expect(screen.getByText("Arc is working")).toBeInTheDocument();
    expect(screen.getByText("Arc Routing")).toBeInTheDocument();
    expect(await screen.findByText(/Switch model:/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Why am I seeing this?" })).toBeInTheDocument();
  });
});

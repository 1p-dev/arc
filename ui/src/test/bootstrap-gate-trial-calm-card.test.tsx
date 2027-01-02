/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BootstrapGate } from "@/components/setup/BootstrapGate";
import { GatewayContext } from "@/gateway/store";
import type { RunCompleteInfo } from "@/hooks/useChatSync";
import { parseTerminalModelFailure, type TerminalModelFailurePresentation } from "@/lib/llm-error-classifier";
import type { RawChatMessage } from "@/lib/message-converter";
import { isCalmFreeTrialFailure } from "@/lib/no-answer/older";
import { ONBOARDING_SESSION_KEY } from "@/lib/onboardingSession";

const mocks = vi.hoisted(() => ({
  onRunComplete: null as ((info: RunCompleteInfo) => void) | null,
  chatBody: null as ReactNode,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: ({ onRunComplete, topRight }: { onRunComplete?: (info: RunCompleteInfo) => void; topRight?: ReactNode }) => {
    mocks.onRunComplete = onRunComplete ?? null;
    return (
      <div data-testid="bootstrap-chat">
        {topRight}
        {mocks.chatBody}
      </div>
    );
  },
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: () => <div data-testid="providers-section" />,
}));

function trialBusyFailure(): TerminalModelFailurePresentation {
  return {
    reason: "rate_limit",
    provider: "player-one-trial",
    title: "Your free Player One AI is busy right now",
    message: "It isn't used up, and it should be back later. You can wait: this costs none of your credit.",
    action: { label: "Connect your own AI", path: "/admin/accounts" },
    attempts: [
      {
        provider: "player-one-trial",
        model: "player-one-ai",
        error: "Provider player-one-trial is in cooldown",
        reason: "rate_limit",
      },
    ],
    availableProviders: [],
    noAnswer: {
      accounts: [],
      cause: { reason: "trial_busy", canConnectOwnAi: true },
      mayHaveActed: false,
      ownMessage: true,
    },
  };
}

function trialUnknownFailure(): TerminalModelFailurePresentation {
  return {
    ...trialBusyFailure(),
    title: "Your free Player One AI can't answer right now",
    message: "Try again later, or connect your own AI, which ends your free Player One AI.",
    noAnswer: {
      accounts: [],
      cause: { reason: "trial_unknown", canConnectOwnAi: true },
      mayHaveActed: false,
      ownMessage: true,
    },
  };
}

function freeTrialUsedUpFailure(
  provider: "player-one-trial" | "player-one-provider" = "player-one-trial",
  model = "player-one-ai",
): TerminalModelFailurePresentation {
  return {
    reason: "rate_limit",
    provider,
    title: "Your free Player One AI is used up",
    message: "Connect your own AI to carry on now, or buy a plan.",
    action: { label: "Connect your own AI", path: "/admin/accounts" },
    links: [{ label: "Buy a plan", href: "https://1p.dev/plans/buy" }],
    attempts: [
      {
        provider,
        model,
        error: "Your free Player One AI is used up.",
        reason: "rate_limit",
        code: "player_one_plan_used_up",
      },
    ],
    availableProviders: [],
  };
}

function ordinaryAuthFailure(): TerminalModelFailurePresentation {
  return {
    reason: "auth",
    provider: "anthropic",
    title: "Anthropic rejected your API key",
    message: "Replace your API key in Accounts.",
    action: { label: "Open Accounts & Pools", path: "/admin/accounts" },
    attempts: [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        error: "401 Unauthorized",
        reason: "auth",
        status: 401,
      },
    ],
    availableProviders: [],
  };
}

function historyRow(type: string, data?: Record<string, unknown>, text = "system"): Record<string, unknown> {
  return {
    role: "user",
    content: text,
    playerOneSystem: { type, severity: type === "onboarding-kickoff" ? "info" : "warn", data },
  };
}

function rawSystemMessage(type: string, data?: Record<string, unknown>): RawChatMessage {
  return {
    role: "user",
    content: "system",
    system: { type, severity: "warn", data },
  };
}

function LocationProbe() {
  const { pathname } = useLocation();
  return <div data-testid="location">{pathname}</div>;
}

function renderGate(opts: {
  kickoffPayload: Record<string, unknown>;
  historyMessages?: Record<string, unknown>[];
  historyOk?: boolean;
}) {
  const request = vi.fn(async (method: string) => {
    if (method === "onboarding.status") return { ok: true, payload: { onboarded: false } };
    if (method === "onboarding.kickoff") return { ok: true, payload: opts.kickoffPayload };
    if (method === "chat.history") {
      return opts.historyOk === false
        ? { ok: false, payload: undefined }
        : { ok: true, payload: { messages: opts.historyMessages ?? [] } };
    }
    return { ok: true, payload: {} };
  });

  render(
    <GatewayContext.Provider value={{ request, on: () => () => {}, status: "connected" } as never}>
      <MemoryRouter initialEntries={["/"]}>
        <LocationProbe />
        <BootstrapGate>
          <div data-testid="app">app</div>
        </BootstrapGate>
      </MemoryRouter>
    </GatewayContext.Provider>,
  );

  return { request };
}

beforeEach(() => {
  localStorage.clear();
  mocks.onRunComplete = null;
  mocks.chatBody = null;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("isCalmFreeTrialFailure", () => {
  it("recognises free trial busy and free trial used up strictly from structured fields", () => {
    expect(isCalmFreeTrialFailure(trialBusyFailure())).toBe(true);
    expect(isCalmFreeTrialFailure(freeTrialUsedUpFailure("player-one-trial", "player-one-ai"))).toBe(true);
    expect(isCalmFreeTrialFailure(freeTrialUsedUpFailure("player-one-provider", "player-one-ai"))).toBe(true);
    expect(isCalmFreeTrialFailure(trialUnknownFailure())).toBe(false);
    expect(isCalmFreeTrialFailure(freeTrialUsedUpFailure("player-one-provider", "claude-haiku-5-5"))).toBe(false);
    expect(isCalmFreeTrialFailure(ordinaryAuthFailure())).toBe(false);
    expect(isCalmFreeTrialFailure(null)).toBe(false);
    expect(isCalmFreeTrialFailure(parseTerminalModelFailure({ invalid: true }))).toBe(false);
  });
});

describe("BootstrapGate suppresses its red error banner for calm free-trial cards", () => {
  it("shows no red banner after reload when the greeting failed with a busy free trial", async () => {
    const { request } = renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialBusyFailure() }),
      ],
    });

    await screen.findByTestId("bootstrap-chat");
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("chat.history", { sessionKey: ONBOARDING_SESSION_KEY, limit: 20 }),
    );
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
  });

  it("shows no red banner after reload when the greeting failed because the free trial is used up", async () => {
    const { request } = renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: freeTrialUsedUpFailure() }),
      ],
    });

    await screen.findByTestId("bootstrap-chat");
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("chat.history", { sessionKey: ONBOARDING_SESSION_KEY, limit: 20 }),
    );
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
  });

  it("shows no red banner without reload when a live kickoff run ends with trial busy or used up", async () => {
    renderGate({ kickoffPayload: { ensured: true, status: "queued" } });

    await screen.findByTestId("bootstrap-chat");
    await waitFor(() => expect(mocks.onRunComplete).toBeTypeOf("function"));

    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-busy",
        messages: [rawSystemMessage("rate-limit", { runId: "run-busy", modelFailure: trialBusyFailure() })],
        success: false,
        error: "⚠️ Your free Player One AI is busy right now.",
      });
    });
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();

    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-busy-live-only",
        messages: [],
        success: false,
        error: "⚠️ Your free Player One AI is busy right now.",
        modelFailure: trialBusyFailure(),
      });
    });
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();

    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-used-up",
        messages: [rawSystemMessage("rate-limit", { runId: "run-used-up", modelFailure: freeTrialUsedUpFailure() })],
        success: false,
        error: "⚠️ Your free Player One AI is used up.",
      });
    });
    expect(screen.queryByText("Your AI provider returned an error")).not.toBeInTheDocument();
  });

  it("keeps the red banner when a newer live error follows an older stored trial_busy row", async () => {
    const olderBusy = rawSystemMessage("rate-limit", { runId: "run-old-busy", modelFailure: trialBusyFailure() });
    renderGate({ kickoffPayload: { ensured: true, status: "queued" } });

    await screen.findByTestId("bootstrap-chat");
    await waitFor(() => expect(mocks.onRunComplete).toBeTypeOf("function"));

    // Non-calm live modelFailure must decide from the live event, never fall back to the older stored trial_busy row.
    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-new-auth",
        messages: [olderBusy],
        success: false,
        error: "Anthropic rejected your API key.",
        modelFailure: ordinaryAuthFailure(),
      });
    });
    expect(screen.getByText("Your AI provider returned an error")).toBeInTheDocument();

    cleanup();
    mocks.onRunComplete = null;
    renderGate({ kickoffPayload: { ensured: true, status: "queued" } });
    await screen.findByTestId("bootstrap-chat");
    await waitFor(() => expect(mocks.onRunComplete).toBeTypeOf("function"));

    // Live error without modelFailure whose runId does not match the older stored trial_busy row keeps the red banner.
    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-new-no-row",
        messages: [olderBusy],
        success: false,
        error: "Connection reset.",
      });
    });
    expect(screen.getByText("Your AI provider returned an error")).toBeInTheDocument();
  });

  it("keeps the red banner after reload for gateway-restart, paid plan used up, and unreadable/empty history", async () => {
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialBusyFailure() }),
        historyRow("gateway-restart"),
      ],
    });
    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();

    cleanup();
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: freeTrialUsedUpFailure("player-one-provider", "claude-haiku-5-5") }),
      ],
    });
    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();

    cleanup();
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyOk: false,
    });
    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();
  });

  it("keeps the red banner and Try again for ordinary errors, trial_unknown, paid plans, and English-only text", async () => {
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialBusyFailure() }),
        historyRow("onboarding-kickoff"),
        historyRow("auth", { modelFailure: ordinaryAuthFailure() }),
      ],
    });

    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again/i })).toBeInTheDocument();

    cleanup();
    mocks.onRunComplete = null;
    renderGate({ kickoffPayload: { ensured: true, status: "queued" } });
    await screen.findByTestId("bootstrap-chat");
    await waitFor(() => expect(mocks.onRunComplete).toBeTypeOf("function"));

    // Plain English text without structured modelFailure must NEVER hide the banner.
    act(() => {
      mocks.onRunComplete?.({
        sessionKey: ONBOARDING_SESSION_KEY,
        runId: "run-english-only",
        messages: [],
        success: false,
        error: "Your free Player One AI is busy right now.",
      });
    });
    expect(screen.getByText("Your AI provider returned an error")).toBeInTheDocument();

    cleanup();
    mocks.onRunComplete = null;
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialUnknownFailure() }),
      ],
    });
    expect(await screen.findByText("Your AI provider returned an error")).toBeInTheDocument();
  });

  it("opens the Providers dialog from Accounts links on cards, returns focus on close, reopens, and leaves other links alone", async () => {
    let externalReached = false;
    mocks.chatBody = (
      <div>
        <Link to="/admin/accounts">Connect your own AI</Link>
        <Link to="/admin/accounts">Buy a plan</Link>
        <Link to="/admin/accounts?account=player-one-trial%3Aplan-1">Open account</Link>
        <a
          href="https://1p.dev/plans/buy"
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => {
            externalReached = !e.defaultPrevented;
            e.preventDefault();
          }}
        >
          Buy external plan
        </a>
        <Link to="/admin/vault">Open Vault</Link>
      </div>
    );
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialBusyFailure() }),
      ],
    });

    await screen.findByTestId("bootstrap-chat");
    // Clicking "Connect your own AI" opens the Providers dialog without leaving the first chat URL.
    fireEvent.click(screen.getByRole("link", { name: "Connect your own AI" }));
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    expect(await screen.findByTestId("providers-section")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/");

    // Closing returns to the chat.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // A second click (e.g. fallback "Buy a plan" to /admin/accounts) opens the dialog again.
    fireEvent.click(screen.getByRole("link", { name: "Buy a plan" }));
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // Query-string /admin/accounts links also open the dialog.
    fireEvent.click(screen.getByRole("link", { name: "Open account" }));
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // External buy link is not intercepted and does not open the dialog.
    fireEvent.click(screen.getByRole("link", { name: "Buy external plan" }));
    expect(externalReached).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Bypass routes like /admin/vault still navigate normally through the gate.
    fireEvent.click(screen.getByRole("link", { name: "Open Vault" }));
    expect(await screen.findByTestId("app")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/admin/vault");

    // Reloading on "/" still shows the first chat.
    cleanup();
    renderGate({
      kickoffPayload: { ensured: false, reason: "failed" },
      historyMessages: [
        historyRow("onboarding-kickoff"),
        historyRow("rate-limit", { modelFailure: trialBusyFailure() }),
      ],
    });
    expect(await screen.findByTestId("bootstrap-chat")).toBeInTheDocument();
  });
});

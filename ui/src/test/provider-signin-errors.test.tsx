/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";

/**
 * A subscription sign-in that fails says so, clearly, and keeps saying so.
 *
 * Operator ruling, 2026-09-28, after a reconnect of a signed-out Claude account
 * silently went nowhere: "It should have properly returned an error." These
 * pin the browser half for Claude, ChatGPT and xAI alike (one component runs
 * all three): the sign-in window closes as a success only on the runtime's
 * confirmation; a refusal shows the runtime's words until dismissed; silence
 * (a timeout, a dropped connection) is named as silence, never as success or
 * as a plain failure; the refresh that falls back to a sign-in says why; and a
 * failure whose window had already closed shows on the account's card.
 */

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    request,
    listeners,
    gateway: {
      status: "connected",
      request,
      httpBaseUrl: "https://gateway.example.test",
      token: "test-token",
      on: vi.fn((event: string, listener: (payload: unknown) => void) => {
        const eventListeners = listeners.get(event) ?? new Set();
        eventListeners.add(listener);
        listeners.set(event, eventListeners);
        return () => eventListeners.delete(listener);
      }),
    },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] })),
      setTable: vi.fn(async () => undefined),
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

const { ProviderSetupScreen } = await import("@/components/setup/ProviderSetupScreen");

const RESTARTED = "This sign-in expired because Player One restarted after it began. Start the sign-in again.";

type Answer = { ok: boolean; payload?: unknown; error?: { code: string; message: string; details?: unknown } };

/** Answer onboard.oauth.start normally and onboard.oauth.callback with `finish`. */
function gatewayAnswers(finish: () => Promise<Answer>) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: [] } };
    if (method === "onboard.oauth.start") {
      return {
        ok: true,
        payload: { authUrl: "https://claude.example.test/authorize", sessionId: "boot.1.uuid", flowType: "code" },
      };
    }
    if (method === "onboard.oauth.callback") return finish();
    throw new Error(`Unexpected request: ${method}`);
  });
}

function renderSignIn(props: { onSuccess?: () => void; onBusyChange?: (busy: boolean) => void } = {}) {
  return render(
    <ProviderSetupScreen
      embedded
      recheck={() => {}}
      initialProviderId="claude-code"
      initialProfileId="anthropic:d3"
      {...props}
    />,
  );
}

async function pasteCode() {
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.change(screen.getByPlaceholderText("Paste code here"), { target: { value: "pasted-code" } });
  fireEvent.click(screen.getByRole("button", { name: "Complete setup" }));
}

function callbackCalls() {
  return state.request.mock.calls.filter(([method]) => method === "onboard.oauth.callback");
}

beforeEach(() => {
  state.request.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the sign-in window", () => {
  it("closes as a success only on the runtime's confirmation", async () => {
    const onSuccess = vi.fn();
    gatewayAnswers(async () => ({ ok: true, payload: { profileId: "anthropic:d3", outcome: "reconnected" } }));
    renderSignIn({ onSuccess });

    await pasteCode();

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce(), { timeout: 3000 });
  });

  it("does NOT close as a success on an answer that confirms nothing", async () => {
    const onSuccess = vi.fn();
    gatewayAnswers(async () => ({ ok: true, payload: {} }));
    renderSignIn({ onSuccess });

    await pasteCode();

    expect(await screen.findByRole("alert")).toHaveTextContent("Player One answered without confirming the sign-in.");
    await act(() => new Promise((resolve) => setTimeout(resolve, 1700)));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("shows a lost sign-in in the runtime's words, keeps it, and starts again from it", async () => {
    gatewayAnswers(async () => ({
      ok: false,
      error: { code: "onboard_oauth_failed", message: RESTARTED, details: { reason: "session_restarted" } },
    }));
    renderSignIn();

    await pasteCode();

    expect(await screen.findByRole("alert")).toHaveTextContent(RESTARTED);
    await act(() => new Promise((resolve) => setTimeout(resolve, 1700)));
    expect(screen.getByRole("alert")).toHaveTextContent(RESTARTED);

    fireEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() =>
      expect(state.request.mock.calls.filter(([method]) => method === "onboard.oauth.start")).toHaveLength(2),
    );
  });

  it("tells the runtime which row it was started from, for a failure whose session is gone", async () => {
    gatewayAnswers(async () => ({ ok: false, error: { code: "onboard_oauth_failed", message: RESTARTED } }));
    renderSignIn();

    await pasteCode();

    await screen.findByRole("alert");
    expect(callbackCalls()[0]?.[1]).toEqual({
      sessionId: "boot.1.uuid",
      callbackUrl: "pasted-code",
      profileId: "anthropic:d3",
    });
  });

  it("shows the wrong-account refusal", async () => {
    const wrongAccount =
      "That sign-in was for Claude (D1), which is already connected, so Claude (D3) was not reconnected.";
    gatewayAnswers(async () => ({
      ok: false,
      error: { code: "onboard_oauth_other_account", message: wrongAccount, details: { reason: "other_account" } },
    }));
    renderSignIn();

    await pasteCode();

    expect(await screen.findByRole("alert")).toHaveTextContent(wrongAccount);
  });

  it("names a finishing call that got no answer as that, and says it may have gone through", async () => {
    const onSuccess = vi.fn();
    gatewayAnswers(async () => {
      throw new GatewayRequestError("Request onboard.oauth.callback timed out", "timeout");
    });
    renderSignIn({ onSuccess });

    await pasteCode();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Player One did not answer within 30 seconds, so this sign-in may or may not have finished. " +
        "Check this account's card: if it still needs signing in, start the sign-in again.",
    );
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("names a dropped connection mid-call", async () => {
    gatewayAnswers(async () => {
      throw new GatewayRequestError("Connection closed", "connection_lost");
    });
    renderSignIn();

    await pasteCode();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The connection to Player One dropped before it answered, so this sign-in may or may not have finished.",
    );
  });

  it("names a start that got no answer, rather than 'Not connected'", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      throw new GatewayRequestError("Not connected", "not_connected");
    });
    renderSignIn();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Player One is not connected, so the sign-in could not start. Wait until Player One is connected, then try again.",
    );
  });

  it("shows a start the runtime refused, in its words", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [] } };
      return {
        ok: false,
        error: {
          code: "onboard_oauth_failed",
          message: "Could not start the xAI sign-in: xAI OAuth discovery failed (HTTP 503). Try again in a moment.",
        },
      };
    });
    renderSignIn();

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start the xAI sign-in");
  });

  it("reports itself busy while the finishing call is in flight, and idle once answered", async () => {
    let answer: (value: Answer) => void = () => {};
    gatewayAnswers(() => new Promise<Answer>((resolve) => { answer = resolve; }));
    const onBusyChange = vi.fn();
    renderSignIn({ onBusyChange });

    await pasteCode();
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));

    await act(async () => answer({ ok: false, error: { code: "onboard_oauth_failed", message: RESTARTED } }));
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });
});

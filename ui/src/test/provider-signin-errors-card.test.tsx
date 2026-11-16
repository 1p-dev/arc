/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";

/**
 * The Providers card's half of "a failed sign-in must say so" (operator
 * ruling, 2026-09-28): the refresh button that falls back to a sign-in says
 * why it fell back and keeps saying it; a refresh with no answer does not
 * open a sign-in that could not finish either; the sign-in dialog cannot be
 * dismissed while its answer is on the way; and a sign-in that failed after
 * its dialog had gone shows on the card when Providers is next opened.
 */

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    statusRow: {} as Record<string, unknown>,
    gateway: {
      status: "connected",
      request,
      on: vi.fn(() => () => {}),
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
vi.mock("@/components/setup/ProviderHelpVideo", () => ({ ProviderHelpVideo: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span> }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// The sign-in itself is provider-signin-errors.test.tsx's; here it only shows
// what it was handed and can report itself busy.
vi.mock("@/components/setup/ProviderSetupScreen", () => ({
  ProviderSetupScreen: ({
    notice,
    initialProfileId,
    onBusyChange,
  }: {
    notice?: string;
    initialProfileId?: string;
    onBusyChange?: (busy: boolean) => void;
  }) => (
    <div data-testid="sign-in" data-profile={initialProfileId}>
      {notice && <p>{notice}</p>}
      <button type="button" onClick={() => onBusyChange?.(true)}>Send the code</button>
      <button type="button" onClick={() => onBusyChange?.(false)}>Answer arrives</button>
    </div>
  ),
}));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProviderAddButton, ProviderAddTriggerProvider } from "@/components/settings/provider-add-trigger";

const REFRESH = "Refresh";
const ACCOUNT_ACTIONS = /account actions$/;

beforeEach(() => {
  state.request.mockReset();
  window.localStorage.clear();
  state.statusRow = { id: "anthropic:d3", provider: "anthropic", source: "profile", type: "oauth" };
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: [state.statusRow] } };
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
});

function answerRefresh(answer: () => Promise<unknown>) {
  const base = state.request.getMockImplementation()!;
  state.request.mockImplementation(async (method: string, params: unknown) =>
    method === "onboard.oauth.refresh" ? answer() : base(method, params),
  );
}

describe("the refresh button's fallback to a sign-in", () => {
  it("says why the refresh failed, on the card and above the sign-in, and keeps it until dismissed", async () => {
    answerRefresh(async () => ({
      ok: false,
      error: { code: "oauth_refresh_failed", message: "OAuth refresh requires reconnecting this provider account" },
    }));
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: ACCOUNT_ACTIONS }));
    fireEvent.click(await screen.findByRole("button", { name: REFRESH }));

    const signIn = await screen.findByTestId("sign-in");
    expect(signIn).toHaveAttribute("data-profile", "anthropic:d3");
    expect(signIn).toHaveTextContent(
      "Refreshing this account failed: OAuth refresh requires reconnecting this provider account. Sign in again to reconnect it.",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("sign-in")).not.toBeInTheDocument());
    const note = screen.getByText("Refresh failed: OAuth refresh requires reconnecting this provider account");
    expect(note).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Refresh failed/)).not.toBeInTheDocument();
  });

  it("does not open a sign-in when the refresh got no answer at all, and says so", async () => {
    answerRefresh(async () => {
      throw new GatewayRequestError("Connection closed", "connection_lost");
    });
    render(<ProvidersSection />);

    fireEvent.click(await screen.findByRole("button", { name: ACCOUNT_ACTIONS }));
    fireEvent.click(await screen.findByRole("button", { name: REFRESH }));

    expect(
      await screen.findByText(
        "The connection to Player One dropped before it answered, so the refresh did not finish. Wait until Player One is connected, then try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("sign-in")).not.toBeInTheDocument();
  });
});

describe("the sign-in dialog while its answer is on the way", () => {
  it("cannot be dismissed until the answer arrives", async () => {
    render(
      <ProviderAddTriggerProvider>
        <ProviderAddButton />
        <ProvidersSection />
      </ProviderAddTriggerProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Add an account" }));
    fireEvent.click(await screen.findByRole("button", { name: "Claude Subscription" }));
    await screen.findByTestId("sign-in");

    fireEvent.click(screen.getByRole("button", { name: "Send the code" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("sign-in")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Answer arrives" }));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("sign-in")).not.toBeInTheDocument());
  });
});

describe("a sign-in that failed after its dialog had gone", () => {
  it("shows on the account's card, with the reason and when, until dismissed", async () => {
    const at = "2026-09-28T11:05:00.000Z";
    state.statusRow = {
      ...state.statusRow,
      lastSignIn: {
        at,
        status: "failed",
        code: "session_restarted",
        summary: "Player One restarted between starting the sign-in and pasting the code",
      },
    };
    const { unmount } = render(<ProvidersSection />);

    const note = await screen.findByText(/^Last sign-in attempt failed \(/);
    expect(note).toHaveTextContent("Player One restarted between starting the sign-in and pasting the code.");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/^Last sign-in attempt failed/)).not.toBeInTheDocument();

    // Dismissed stays dismissed on the next visit; a newer failure shows again.
    unmount();
    render(<ProvidersSection />);
    fireEvent.click(await screen.findByRole("button", { name: ACCOUNT_ACTIONS }));
    await screen.findByRole("button", { name: REFRESH });
    expect(screen.queryByText(/^Last sign-in attempt failed/)).not.toBeInTheDocument();
  });

  it("says a sign-in that never finished was never finished", async () => {
    state.statusRow = {
      ...state.statusRow,
      lastSignIn: { at: "2026-09-28T11:05:00.000Z", status: "unfinished", summary: "it was started but never finished" },
    };
    render(<ProvidersSection />);

    expect(await screen.findByText(/^Last sign-in attempt failed \(.*\): it was started but never finished\.$/)).toBeInTheDocument();
  });
});

/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "@/gateway/requestError";

/**
 * The Accounts page's half of "a failed sign-in must say so" (operator ruling,
 * 2026-09-28): the refresh button inside the account window that falls back to
 * a sign-in says why it fell back and keeps saying it until dismissed; a
 * refresh with no answer does not open a sign-in that could not finish either;
 * the sign-in dialog cannot be dismissed while its answer is on the way; and a
 * sign-in that failed after its dialog had gone flags "Sign-in failed" on the
 * account's row and shows the full reason inside the account window until
 * dismissed.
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
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: ({ name }: { name: string }) => <span>{name} logo</span> }));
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

beforeEach(() => {
  state.request.mockReset();
  window.localStorage.clear();
  state.statusRow = { id: "anthropic:d3", provider: "anthropic", source: "profile", type: "oauth" };
  state.request.mockImplementation(async (method: string) => {
    if (method === "onboard.status") return { ok: true, payload: { providers: [state.statusRow] } };
    if (method === "providers.available") {
      return {
        ok: true,
        payload: {
          providers: [
            {
              id: "anthropic",
              label: "Anthropic",
              authKinds: ["oauth", "api_key"],
              connectCards: [
                {
                  cardId: "claude-code",
                  provider: "anthropic",
                  title: "Claude Subscription",
                  subtitle: "Sign in with your Claude Pro or Max account",
                  auth: "oauth",
                  oauthProviderLabel: "Claude",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") return { ok: false, error: { message: "unknown" } };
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

/** Opens the real account window by pressing the account's row. */
async function openAccountWindow() {
  fireEvent.click(await screen.findByRole("button", { name: /: details$/ }));
  return screen.findByRole("dialog");
}

describe("the refresh button's fallback to a sign-in", () => {
  it("says why the refresh failed, in the account window and above the sign-in, and keeps it until dismissed", async () => {
    answerRefresh(async () => ({
      ok: false,
      error: { code: "oauth_refresh_failed", message: "OAuth refresh requires reconnecting this provider account" },
    }));
    render(<ProvidersSection />);

    const accountDialog = await openAccountWindow();
    fireEvent.click(within(accountDialog).getByRole("button", { name: REFRESH }));

    const signIn = await screen.findByTestId("sign-in");
    expect(signIn).toHaveAttribute("data-profile", "anthropic:d3");
    expect(signIn).toHaveTextContent(
      "Refreshing this account failed: OAuth refresh requires reconnecting this provider account. Sign in again to reconnect it.",
    );

    // Close the sign-in dialog; let Radix DismissableLayer finish registering the topmost layer first.
    await act(async () => {});
    fireEvent.keyDown(signIn, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("sign-in")).not.toBeInTheDocument());
    const openWindow = screen.queryByRole("dialog") ?? (await openAccountWindow());
    const note = await within(openWindow).findByText(
      "Refresh failed: OAuth refresh requires reconnecting this provider account",
    );
    expect(note).toBeInTheDocument();

    fireEvent.click(within(openWindow).getByRole("button", { name: "Dismiss" }));
    expect(within(openWindow).queryByText(/Refresh failed/)).not.toBeInTheDocument();
  });

  it("does not open a sign-in when the refresh got no answer at all, and says so", async () => {
    answerRefresh(async () => {
      throw new GatewayRequestError("Connection closed", "connection_lost");
    });
    render(<ProvidersSection />);

    const accountDialog = await openAccountWindow();
    fireEvent.click(within(accountDialog).getByRole("button", { name: REFRESH }));

    expect(
      await within(accountDialog).findByText(
        "The connection to Arc dropped before it answered, so the refresh did not finish. Wait until Arc is connected, then try again.",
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
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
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
  it("shows a Sign-in failed badge on the account row while undismissed, and clears it once dismissed in the window", async () => {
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
    render(<ProvidersSection />);

    const row = (await screen.findByRole("listitem")) as HTMLElement;
    const badge = row.querySelector(`[data-sign-in-failed="anthropic:d3"]`);
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("Sign-in failed");

    const accountDialog = await openAccountWindow();
    fireEvent.click(within(accountDialog).getByRole("button", { name: "Dismiss" }));
    expect(row.querySelector(`[data-sign-in-failed="anthropic:d3"]`)).toBeNull();
  });

  it("shows in the account window, with the reason and when, until dismissed", async () => {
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

    const accountDialog = await openAccountWindow();
    const note = await within(accountDialog).findByText(/^Last sign-in attempt failed \(/);
    expect(note).toHaveTextContent("Player One restarted between starting the sign-in and pasting the code.");

    fireEvent.click(within(accountDialog).getByRole("button", { name: "Dismiss" }));
    expect(within(accountDialog).queryByText(/^Last sign-in attempt failed/)).not.toBeInTheDocument();

    // Dismissed stays dismissed on the next visit; a newer failure shows again.
    unmount();
    render(<ProvidersSection />);
    await screen.findByRole("button", { name: /: details$/ });
    expect(document.querySelector(`[data-sign-in-failed="anthropic:d3"]`)).toBeNull();
    const nextDialog = await openAccountWindow();
    expect(within(nextDialog).getByRole("button", { name: REFRESH })).toBeInTheDocument();
    expect(within(nextDialog).queryByText(/^Last sign-in attempt failed/)).not.toBeInTheDocument();
  });

  it("says a sign-in that never finished was never finished", async () => {
    state.statusRow = {
      ...state.statusRow,
      lastSignIn: { at: "2026-09-28T11:05:00.000Z", status: "unfinished", summary: "it was started but never finished" },
    };
    render(<ProvidersSection />);

    const row = (await screen.findByRole("listitem")) as HTMLElement;
    expect(row.querySelector(`[data-sign-in-failed="anthropic:d3"]`)).toHaveTextContent("Sign-in failed");

    const accountDialog = await openAccountWindow();
    expect(
      await within(accountDialog).findByText(
        /^Last sign-in attempt failed \(.*\): it was started but never finished\.$/,
      ),
    ).toBeInTheDocument();
  });
});

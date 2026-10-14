import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: mocks.request,
    httpBaseUrl: "https://gateway.example.test",
    token: "test-token",
  }),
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

beforeEach(() => {
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params?: { provider?: string }) => {
    if (method === "onboard.oauth.start") {
      return {
        ok: true,
        payload: {
          authUrl: "https://auth.example.test/sign-in",
          sessionId: "oauth-session",
          flowType: params?.provider === "xai" ? "code" : "redirect",
        },
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

/** Every connect action waits for the provider data terms tick (provider-data-terms.test.tsx owns that rule). */
async function confirmDataTerms() {
  fireEvent.click(await screen.findByRole("checkbox"));
}

describe("provider redirect warning dialog", () => {
  it("portals outside the provider dialog and stays within the viewport", async () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Manage Provider</DialogTitle>
          <DialogDescription>Update the provider connection.</DialogDescription>
          <ProviderSetupScreen
            embedded
            initialProviderId="codex"
            recheck={() => {}}
          />
        </DialogContent>
      </Dialog>,
    );

    const providerDialog = screen.getByRole("dialog", { name: "Manage Provider" });
    await confirmDataTerms();
    const signInButton = await screen.findByRole("button", { name: "Sign in with ChatGPT" });

    vi.useFakeTimers();
    signInButton.focus();
    fireEvent.click(signInButton);

    const warningDialog = screen.getByRole("dialog", { name: "Before You Sign In" });
    expect(providerDialog).not.toContainElement(warningDialog);
    expect(warningDialog.closest("[data-player-one-modal-layer]")).not.toBeNull();
    expect(warningDialog).toHaveClass(
      "max-h-[calc(100dvh-2rem)]",
      "overflow-y-auto",
      "overscroll-contain",
    );

    act(() => vi.advanceTimersByTime(2_200));
    fireEvent.click(screen.getByRole("button", { name: "I don’t understand" }));
    expect(screen.getByText("Here’s What Will Happen")).toBeVisible();

    fireEvent.keyDown(warningDialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Before You Sign In" })).not.toBeInTheDocument();
  });

  it("describes xAI's current authorization-code handoff", async () => {
    render(
      <ProviderSetupScreen
        embedded
        initialProviderId="xai"
        recheck={() => {}}
      />,
    );

    expect(
      await screen.findByText(
        "After allowing access, xAI will show an authorization code. Copy it and paste it below.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/can't connect/i)).not.toBeInTheDocument();
    await confirmDataTerms();
    expect(screen.getByRole("link", { name: "Sign in with xAI" })).toBeVisible();
    expect(screen.getByText("Your Authorization Code")).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Paste code here");
  });
});

describe("Kimi product guidance", () => {
  it("surfaces Kimi Code with the subscription providers", () => {
    render(<ProviderSetupScreen embedded recheck={() => {}} />);

    expect(screen.getByRole("button", { name: /Kimi Code Subscription/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Kimi API Pay as you go/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /More providers/ }));
    expect(screen.getByRole("button", { name: /Kimi API Pay as you go/ })).toBeVisible();
  });

  it("identifies the Kimi Code key as membership-backed", async () => {
    render(
      <ProviderSetupScreen
        embedded
        initialProviderId="kimi"
        recheck={() => {}}
      />,
    );

    // The Overseas console: the default region for a new Kimi Code connection.
    expect(await screen.findByRole("link", { name: "Create a Kimi Code API key" })).toHaveAttribute(
      "href",
      "https://www.kimi.ai/code/console",
    );
    expect(
      screen.getByText(/Kimi API keys and credit are separate and will not work here/),
    ).toBeVisible();
    expect(screen.queryByText("Agents burn through tokens fast.")).not.toBeInTheDocument();
  });

  it("identifies Kimi API as separately billed", async () => {
    render(
      <ProviderSetupScreen
        embedded
        initialProviderId="moonshot"
        recheck={() => {}}
      />,
    );

    expect(await screen.findByRole("link", { name: "Create a Kimi API key" })).toHaveAttribute(
      "href",
      "https://platform.kimi.ai/console/api-keys",
    );
    expect(
      screen.getByText(/Kimi Code keys and membership allowance will not work here/),
    ).toBeVisible();
    expect(screen.getByText("Agents burn through tokens fast.")).toBeVisible();
  });

  it("deletes a captured Kimi key when provider validation rejects it", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.connect") {
        return {
          ok: false,
          error: {
            message: "This key belongs under Kimi API instead.",
            details: { safeToDiscardCredentialRef: true },
          },
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/__jobs__/vault/capture/begin")) {
        return new Response(JSON.stringify({ uploadPath: "/__jobs__/vault/capture/upload-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/__jobs__/vault/capture/upload-1")) {
        return new Response(
          JSON.stringify({
            receipt: { id: "receipt-1" },
            item: { ref: { source: "vault", provider: "player-one", id: "captured-kimi-key" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/__jobs__/vault/admin")) {
        const body = JSON.parse(String(init?.body)) as { action?: string; ref?: { id?: string } };
        expect(body).toMatchObject({ action: "delete", ref: { id: "captured-kimi-key" } });
        return new Response(
          JSON.stringify({
            ok: true,
            deleted: { source: "vault", provider: "player-one", id: "captured-kimi-key" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ProviderSetupScreen embedded initialProviderId="kimi" recheck={() => {}} />);
    const input = await screen.findByPlaceholderText("Kimi Code API key");
    fireEvent.change(input, { target: { value: "wrong-surface-key" } });
    await confirmDataTerms();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    expect(await screen.findByText("This key belongs under Kimi API instead.")).toBeVisible();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  });

  it("retains a captured key after an ambiguous post-validation failure", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.connect") {
        return { ok: false, error: { message: "Provider store unavailable." } };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/__jobs__/vault/capture/begin")) {
        return new Response(JSON.stringify({ uploadPath: "/__jobs__/vault/capture/upload-2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/__jobs__/vault/capture/upload-2")) {
        return new Response(
          JSON.stringify({
            receipt: { id: "receipt-2" },
            item: { ref: { source: "vault", provider: "player-one", id: "ambiguous-kimi-key" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ProviderSetupScreen embedded initialProviderId="kimi" recheck={() => {}} />);
    fireEvent.change(await screen.findByPlaceholderText("Kimi Code API key"), {
      target: { value: "possibly-connected-key" },
    });
    await confirmDataTerms();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    expect(await screen.findByText("Provider store unavailable.")).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

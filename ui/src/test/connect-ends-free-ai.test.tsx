/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConnectableProviders } from "@/lib/providerConnectCards";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  desktop: true,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({ desktop: state.desktop, phone: !state.desktop, panel: false, kind: state.desktop ? "desktop" : "phone" }),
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

const ENDS = "This ends your free Player One AI.";
const CAN_END = "This can end your free Player One AI.";
const UNKNOWN = "Arc can't tell whether this ends your free Player One AI.";

function mockGateway(providers: unknown[], onboardProviders?: unknown[]) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers } };
    if (method === "onboard.status") {
      return onboardProviders !== undefined
        ? { ok: true, payload: { providers: onboardProviders } }
        : { ok: false, error: { message: "unreadable" } };
    }
    if (method === "onboard.oauth.start") {
      return {
        ok: true,
        payload: {
          authUrl: "https://claude.example.invalid/oauth/authorize",
          sessionId: "test-oauth-session",
          flowType: "code",
        },
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
}

beforeEach(() => {
  state.request.mockReset();
  state.desktop = true;
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("parseConnectableProviders trial-ending flags", () => {
  it("keeps explicit true flags and omits absent or non-boolean values", () => {
    const rows = parseConnectableProviders({
      providers: [
        {
          id: "anthropic",
          label: "Anthropic",
          newAccount: {
            key: { serves: ["chat"], phrase: "pay_per_use" },
            signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
          },
        },
        {
          id: "synthetic",
          label: "Synthetic",
          newAccount: {
            key: {
              serves: ["chat"],
              phrase: "pay_per_use",
              endsTrialIfOnPlan: true,
              endsTrialOnConnect: "yes",
              endsTrialUnknownIfOnPlan: true,
            },
            signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialUnknown: true },
          },
        },
      ],
    });
    expect(rows[0]?.newAccount?.signIn?.endsTrialOnConnect).toBe(true);
    expect(rows[0]?.newAccount?.key?.endsTrialOnConnect).toBeUndefined();
    expect(rows[1]?.newAccount?.key?.endsTrialIfOnPlan).toBe(true);
    expect(rows[1]?.newAccount?.key?.endsTrialOnConnect).toBeUndefined();
    expect(rows[1]?.newAccount?.key?.endsTrialUnknownIfOnPlan).toBe(true);
    expect(rows[1]?.newAccount?.signIn?.endsTrialUnknown).toBe(true);
  });
});

describe("quiet free-AI warning before connect buttons", () => {
  it("stands above the FIRST button on two-step browser sign-ins, not above Complete setup", async () => {
    mockGateway([
      {
        id: "anthropic",
        label: "Anthropic",
        newAccount: {
          key: { serves: ["chat"], phrase: "pay_per_use" },
          signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="claude-code" />);

    const note = await screen.findByText(ENDS);
    const signInBtn = screen.getByRole("button", { name: /Sign in with Anthropic/i });
    const completeBtn = screen.getByRole("button", { name: "Complete setup" });

    expect(note.compareDocumentPosition(signInBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(signInBtn.compareDocumentPosition(completeBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.parentElement?.contains(signInBtn)).toBe(true);
    expect(note.parentElement?.contains(completeBtn)).toBe(false);
    expect(screen.getAllByText(ENDS)).toHaveLength(1);
  });

  it("shows nothing when the runtime field is absent", async () => {
    mockGateway([
      {
        id: "anthropic",
        label: "Anthropic",
        newAccount: {
          key: { serves: ["chat"], phrase: "pay_per_use" },
          signIn: { serves: ["chat"], phrase: "in_your_plan" },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="claude-code" />);
    await screen.findByRole("button", { name: /Sign in with Anthropic/i });
    expect(screen.queryByText(ENDS)).toBeNull();
    expect(screen.queryByText(CAN_END)).toBeNull();
  });

  it("says 'can end' on GitHub Copilot above Sign in with GitHub and above Save token", async () => {
    mockGateway([
      {
        id: "github-copilot",
        label: "GitHub Copilot",
        authKinds: ["device_code", "api_key"],
        connectCards: [
          {
            cardId: "github-copilot",
            title: "GitHub Copilot",
            auth: "device_code",
            oauthProviderLabel: "GitHub",
          },
        ],
        newAccount: {
          key: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
          signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="github-copilot" />);

    const signIn = await screen.findByRole("button", { name: "Sign in with GitHub" });
    const firstNote = screen.getByText(CAN_END);
    expect(firstNote.compareDocumentPosition(signIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Use a token instead/i }));
    const saveToken = await screen.findByRole("button", { name: "Save token" });
    const notes = screen.getAllByText(CAN_END);
    expect(notes).toHaveLength(2);
    expect((notes[1]?.compareDocumentPosition(saveToken) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the line above Save provider for flat-rate keys and follows the on-plan switch", async () => {
    mockGateway([
      {
        id: "synthetic",
        label: "Synthetic",
        authKinds: ["api_key"],
        card: {
          auth: "api_key",
          description: "Synthetic models",
          keyPlaceholder: "syn_...",
          keyHelp: { url: "https://synthetic.example.test/keys", linkText: "Get key" },
        },
        account: { accountPlan: true },
        newAccount: {
          key: { serves: ["chat"], phrase: "pay_per_use", endsTrialIfOnPlan: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="synthetic" />);

    const saveBtn = await screen.findByRole("button", { name: "Save provider" });
    expect(screen.queryByText(ENDS)).toBeNull();

    const planSwitch = screen.getByRole("switch");
    fireEvent.click(planSwitch);
    const note = await screen.findByText(ENDS);
    expect(note.compareDocumentPosition(saveBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(planSwitch);
    await waitFor(() => expect(screen.queryByText(ENDS)).toBeNull());
  });

  it("hides the line when reconnecting an already-routable account, warns on a turned-off key, and says can't tell when status fails", async () => {
    const kimiRow = {
      id: "kimi",
      label: "Kimi Code",
      authKinds: ["api_key"],
      card: {
        auth: "api_key",
        description: "Kimi membership",
        keyPlaceholder: "kimi_...",
        keyHelp: { url: "https://kimi.example.test/keys", linkText: "Get key" },
      },
      newAccount: {
        key: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
      },
    };

    // Already-routable key: onboard.status omits reconnectEndsTrial -> no warning.
    mockGateway([kimiRow], [{ id: "kimi:default", provider: "kimi" }]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="kimi" initialProfileId="kimi:default" />);
    await screen.findByRole("button", { name: "Save provider" });
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("onboard.status", {}));
    expect(screen.queryByText(ENDS)).toBeNull();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    cleanup();

    // Turned-off own key: onboard.status carries reconnectEndsTrial: true -> shows warning above Save provider.
    mockGateway([kimiRow], [{ id: "kimi:default", provider: "kimi", reconnectEndsTrial: true }]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="kimi" initialProfileId="kimi:default" />);
    const saveBtn = await screen.findByRole("button", { name: "Save provider" });
    const warn = await screen.findByText(ENDS);
    expect(warn.compareDocumentPosition(saveBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    // Unreadable onboard.status on reconnect -> says Arc can't tell.
    mockGateway([kimiRow], undefined);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="kimi" initialProfileId="kimi:default" />);
    const saveFailed = await screen.findByRole("button", { name: "Save provider" });
    const unknown = await screen.findByText(UNKNOWN);
    expect(unknown.compareDocumentPosition(saveFailed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    // Turned-off accountPlan key follows the plan switch.
    mockGateway(
      [
        {
          id: "synthetic",
          label: "Synthetic",
          authKinds: ["api_key"],
          card: {
            auth: "api_key",
            description: "Synthetic models",
            keyPlaceholder: "syn_...",
            keyHelp: { url: "https://synthetic.example.test/keys", linkText: "Get key" },
          },
          account: { accountPlan: true },
          newAccount: {
            key: { serves: ["chat"], phrase: "pay_per_use", endsTrialIfOnPlan: true },
          },
        },
      ],
      [{ id: "synthetic:default", provider: "synthetic", accountPlan: true, reconnectEndsTrialIfOnPlan: true }],
    );
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="synthetic" initialProfileId="synthetic:default" />);
    expect(await screen.findByText(ENDS)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(screen.queryByText(ENDS)).toBeNull());
  });

  it("says Arc can't tell when providers.available fails or returns endsTrialUnknown", async () => {
    // 1. providers.available request fails -> shows unknown line above Sign in with Anthropic.
    state.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: false, error: { message: "unavailable" } };
      if (method === "onboard.oauth.start") {
        return {
          ok: true,
          payload: {
            authUrl: "https://claude.example.invalid/oauth/authorize",
            sessionId: "test-oauth-session",
            flowType: "code",
          },
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="claude-code" />);
    const signInBtn = await screen.findByRole("button", { name: /Sign in with Anthropic/i });
    const unknownNote = await screen.findByText(UNKNOWN);
    expect(unknownNote.compareDocumentPosition(signInBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();

    // 2. providers.available returns endsTrialUnknown: true (unreadable auth store on runtime).
    mockGateway([
      {
        id: "anthropic",
        label: "Anthropic",
        newAccount: {
          key: { serves: ["chat"], phrase: "pay_per_use" },
          signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialUnknown: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="claude-code" />);
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    cleanup();

    // 3. providers.available returns endsTrialUnknownIfOnPlan: true -> follows the on-plan switch.
    mockGateway([
      {
        id: "synthetic",
        label: "Synthetic",
        authKinds: ["api_key"],
        card: {
          auth: "api_key",
          description: "Synthetic models",
          keyPlaceholder: "syn_...",
          keyHelp: { url: "https://synthetic.example.test/keys", linkText: "Get key" },
        },
        account: { accountPlan: true },
        newAccount: {
          key: { serves: ["chat"], phrase: "pay_per_use", endsTrialUnknownIfOnPlan: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="synthetic" />);
    await screen.findByRole("button", { name: "Save provider" });
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    fireEvent.click(screen.getByRole("switch"));
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
  });

  it("does not auto-focus the authorization code input on a phone so the screen stays at the steps and data terms", async () => {
    state.desktop = false;
    mockGateway([
      {
        id: "anthropic",
        label: "Anthropic",
        newAccount: {
          signIn: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true },
        },
      },
    ]);
    render(<ProviderSetupScreen recheck={() => {}} initialProviderId="claude-code" />);

    const codeInput = await screen.findByPlaceholderText("Paste code here");
    expect(document.activeElement).not.toBe(codeInput);
  });

  it("holds custom and reconnect forms pending until trial status answers so buttons never jump or fire early", async () => {
    // 1. Custom provider stays in aria-busy pending state while providers.available is in flight
    //    (matching catalogued providers), so Save provider neither fires early nor jumps down when the line arrives.
    let resolveAvailable!: (val: unknown) => void;
    state.request.mockImplementation((method: string) => {
      if (method === "providers.available") {
        return new Promise((resolve) => {
          resolveAvailable = resolve;
        });
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const { container } = render(<ProviderSetupScreen recheck={() => {}} initialProviderId="custom" />);
    expect(container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save provider" })).not.toBeInTheDocument();

    resolveAvailable({
      ok: true,
      payload: {
        providers: [
          {
            id: "custom",
            label: "Custom",
            newAccount: { key: { serves: ["chat"], phrase: "pay_per_use", endsTrialUnknown: true } },
          },
        ],
      },
    });
    expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Provider name"), { target: { value: "My Endpoint" } });
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://api.example.test" } });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-custom-key" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Save provider" })).toBeEnabled();
    cleanup();

    // 2. Reconnect key stays in aria-busy pending state while onboard.status is in flight,
    //    then mounts once with the warning line already above Save provider (zero button jump).
    let resolveStatus!: (val: unknown) => void;
    state.request.mockImplementation((method: string) => {
      if (method === "providers.available") {
        return Promise.resolve({
          ok: true,
          payload: {
            providers: [
              {
                id: "kimi",
                label: "Kimi Code",
                authKinds: ["api_key"],
                card: {
                  auth: "api_key",
                  description: "Kimi membership",
                  keyPlaceholder: "kimi_...",
                  keyHelp: { url: "https://kimi.example.test/keys", linkText: "Get key" },
                },
                newAccount: { key: { serves: ["chat"], phrase: "in_your_plan", endsTrialOnConnect: true } },
              },
            ],
          },
        });
      }
      if (method === "onboard.status") {
        return new Promise((resolve) => {
          resolveStatus = resolve;
        });
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const reconnectView = render(
      <ProviderSetupScreen recheck={() => {}} initialProviderId="kimi" initialProfileId="kimi:default" />,
    );
    await waitFor(() =>
      expect(state.request.mock.calls.some(([method]) => method === "onboard.status")).toBe(true),
    );
    expect(reconnectView.container.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save provider" })).not.toBeInTheDocument();

    resolveStatus({
      ok: true,
      payload: { providers: [{ id: "kimi:default", provider: "kimi", reconnectEndsTrial: true }] },
    });
    expect(await screen.findByText(ENDS)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "kimi_test_key" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Save provider" })).toBeEnabled();
  });
});

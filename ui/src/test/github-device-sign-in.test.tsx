/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GitHub Copilot's "Sign in with GitHub" (GitHub's device flow), the second way beside a pasted token on its card.
 * Pinned here: the sign-in starts only on the press and after the provider's data terms; the code the runtime answers
 * is shown with GitHub's page, and nothing from the browser reaches GitHub (the panel only reads the runtime's
 * `onboard.oauth.status`); the window closes as a success only when the runtime names the account it wrote; a
 * declined or expired sign-in shows the runtime's own words.
 */

const state = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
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
const { readDeviceSignIn } = await import("@/lib/github-device-sign-in");

const COPILOT_ROW = {
  id: "github-copilot",
  label: "GitHub Copilot",
  authKinds: ["api_key"],
  card: {
    auth: "api_key",
    description: "Copilot through your GitHub account",
    keyPlaceholder: "github_pat_...",
    keyHelp: { url: "https://github.com/settings/personal-access-tokens/new", linkText: "Make a token" },
  },
};

const STARTED = {
  authUrl: "https://github.com/login/device",
  sessionId: "boot.1.uuid",
  flowType: "device",
  userCode: "ABCD-1234",
  expiresAt: Date.now() + 15 * 60_000,
};

type Answer = { ok: boolean; payload?: unknown; error?: { code: string; message: string } };

function gatewayAnswers(statuses: Answer[]) {
  const queue = [...statuses];
  state.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: [COPILOT_ROW] } };
    if (method === "onboard.oauth.start") return { ok: true, payload: STARTED };
    if (method === "onboard.oauth.status") return queue.length > 1 ? queue.shift() : queue[0];
    throw new Error(`Unexpected request: ${method}`);
  });
}

function renderCopilot(props: { onSuccess?: (connected?: unknown) => void; initialProfileId?: string } = {}) {
  return render(<ProviderSetupScreen recheck={() => {}} initialProviderId="github-copilot" {...props} />);
}

const calls = (method: string) => state.request.mock.calls.filter(([name]) => name === method);

beforeEach(() => {
  state.request.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Sign in with GitHub on the GitHub Copilot card", () => {
  // Operator, 2026-11-23: the sign-in was tucked under the token form and hard to find. It leads now, as in VS Code,
  // JetBrains and GitHub's CLI, and the token waits behind "Use a token instead".
  it("leads with Sign in with GitHub and folds the token form under Use a token instead", async () => {
    gatewayAnswers([{ ok: true, payload: { status: "pending" } }]);
    renderCopilot();

    const signIn = await screen.findByRole("button", { name: "Sign in with GitHub" });
    const fallback = screen.getByRole("button", { name: "Use a token instead" });
    // The sign-in comes first in reading order, and no token field shows until asked for.
    expect(signIn.compareDocumentPosition(fallback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fallback).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("GitHub token")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save token" })).toBeNull();

    fireEvent.click(fallback);
    expect(fallback).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(fallback.getAttribute("aria-controls") ?? "")).not.toBeNull();
    expect(screen.getByLabelText("GitHub token")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save token" })).toBeDisabled();
  });

  it("starts nothing before the press, and the press waits for the data terms", async () => {
    gatewayAnswers([{ ok: true, payload: { status: "pending" } }]);
    renderCopilot();

    const signIn = await screen.findByRole("button", { name: "Sign in with GitHub" });
    expect(signIn).toBeDisabled();
    expect(calls("onboard.oauth.start")).toHaveLength(0);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(signIn);

    await screen.findByText("ABCD-1234");
    expect(calls("onboard.oauth.start")).toEqual([["onboard.oauth.start", { provider: "github-copilot" }]]);
    expect(screen.getByRole("link", { name: /Open GitHub/ })).toHaveAttribute("href", "https://github.com/login/device");
  });

  it("signs an account back in when it was opened for one", async () => {
    gatewayAnswers([{ ok: true, payload: { status: "pending" } }]);
    renderCopilot({ initialProfileId: "github-copilot:default" });

    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));

    await screen.findByText("ABCD-1234");
    expect(calls("onboard.oauth.start")[0]?.[1]).toEqual({ provider: "github-copilot", profileId: "github-copilot:default" });
  });

  it("closes as a success with the account the runtime wrote, once it says done", async () => {
    const onSuccess = vi.fn();
    gatewayAnswers([
      { ok: true, payload: { status: "pending" } },
      { ok: true, payload: { status: "done", profileId: "github-copilot:octo" } },
    ]);
    renderCopilot({ onSuccess });

    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
    await screen.findByText("ABCD-1234");

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith({ profileId: "github-copilot:octo", signIn: true }), {
      timeout: 12_000,
    });
    // The panel only ever read the runtime's record: the browser never names a device code or calls GitHub.
    for (const [, params] of calls("onboard.oauth.status")) {
      expect(params).toEqual({ sessionId: "boot.1.uuid" });
    }
  }, 15_000);

  it("shows a declined sign-in in the runtime's words and stops reading", async () => {
    gatewayAnswers([{ ok: true, payload: { status: "denied", error: "The sign-in was declined on GitHub." } }]);
    renderCopilot();

    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));

    expect(await screen.findByRole("alert", {}, { timeout: 6000 })).toHaveTextContent(
      "The sign-in was declined on GitHub.",
    );
    const reads = calls("onboard.oauth.status").length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 3500)));
    expect(calls("onboard.oauth.status")).toHaveLength(reads);
  }, 15_000);

  it("shows a sign-in the runtime no longer holds as over", async () => {
    gatewayAnswers([
      { ok: false, error: { code: "onboard_oauth_failed", message: "No sign-in with that id is waiting here." } },
    ]);
    renderCopilot();

    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));

    expect(await screen.findByRole("alert", {}, { timeout: 6000 })).toHaveTextContent(
      "No sign-in with that id is waiting here.",
    );
  }, 15_000);
});

describe("readDeviceSignIn", () => {
  it("takes only a device sign-in's whole answer", () => {
    expect(readDeviceSignIn(STARTED)).toEqual({
      sessionId: "boot.1.uuid",
      userCode: "ABCD-1234",
      url: "https://github.com/login/device",
      expiresAt: STARTED.expiresAt,
    });
    expect(readDeviceSignIn({ ...STARTED, flowType: "code" })).toBeUndefined();
    expect(readDeviceSignIn({ ...STARTED, userCode: undefined })).toBeUndefined();
    expect(readDeviceSignIn(undefined)).toBeUndefined();
  });
});

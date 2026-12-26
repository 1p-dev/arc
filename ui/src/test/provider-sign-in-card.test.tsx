/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertToThreadMessages } from "@/lib/message-converter";

/**
 * The chat card for a "Sign in with GitHub" an agent started (the runtime's `provider-sign-in` entry). Pinned: the
 * code and link come from the entry alone (security review of lane O3, finding 2), a link to any page but GitHub's
 * own is not drawn, the card says to approve only Arc, a done sign-in names the GitHub login, an ended one says so,
 * and the entry's lifecycle folds to its latest state.
 */

const state = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

const { ProviderSignInCard } = await import("@/components/chat/ProviderSignInCard");

const pending = {
  signInId: "boot.1.uuid",
  provider: "github-copilot",
  status: "pending",
  userCode: "WDJB-MJHT",
  verificationUri: "https://github.com/login/device",
  expiresAt: Date.now() + 15 * 60_000,
};

beforeEach(() => {
  state.request.mockReset();
  state.request.mockResolvedValue({ ok: true, payload: { status: "pending" } });
});
afterEach(() => cleanup());

describe("the chat's GitHub Copilot sign-in card", () => {
  it("shows the entry's code and GitHub's page, and says to approve only Arc", () => {
    render(<ProviderSignInCard system={{ data: pending }} />);
    expect(screen.getByText("WDJB-MJHT")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open GitHub/ })).toHaveAttribute(
      "href",
      "https://github.com/login/device",
    );
    expect(screen.getByText(/Approve only if GitHub's page asks you to authorize/)).toHaveTextContent("Arc");
  });

  it("draws no link to a page that is not GitHub's own", () => {
    render(
      <ProviderSignInCard
        system={{ data: { ...pending, verificationUri: "https://github.com.evil.example/login/device" } }}
      />,
    );
    expect(screen.getByText("WDJB-MJHT")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("names the GitHub login once the sign-in is done", () => {
    render(
      <ProviderSignInCard
        system={{
          data: { signInId: "boot.1.uuid", status: "done", login: "octocat", profileId: "github-copilot:octocat" },
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Signed in to GitHub as octocat. GitHub Copilot is connected.",
    );
  });

  it("says GitHub Copilot stayed off when the provider stayed off", () => {
    render(
      <ProviderSignInCard
        system={{
          data: {
            signInId: "boot.1.uuid",
            status: "done",
            login: "octocat",
            profileId: "github-copilot:octocat",
            providerStayedOff: true,
          },
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Signed in to GitHub as octocat. The sign-in was saved. GitHub Copilot stayed off.",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("GitHub Copilot is connected.");
  });

  it("says that Chat was left off for the free trial, only when the done entry says so", () => {
    const LEFT_OFF = "Chat was left off for this account, because switching it on ends your Player One free trial.";
    const done = { signInId: "boot.1.uuid", status: "done", login: "octocat", profileId: "github-copilot:octocat" };
    render(<ProviderSignInCard system={{ data: { ...done, chatHeldForTrial: true } }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Signed in to GitHub as octocat. GitHub Copilot is connected.");
    expect(screen.getByText(LEFT_OFF)).toBeInTheDocument();
    cleanup();

    render(<ProviderSignInCard system={{ data: done }} />);
    expect(screen.queryByText(LEFT_OFF)).toBeNull();
    cleanup();
    render(<ProviderSignInCard system={{ data: { ...pending, chatHeldForTrial: true } }} />);
    expect(screen.queryByText(LEFT_OFF)).toBeNull();
  });

  it("turns to the login when its live read says done", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { status: "done", profileId: "github-copilot:octocat", login: "octocat" },
    });
    render(<ProviderSignInCard system={{ data: pending }} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Signed in to GitHub as octocat"), {
      timeout: 6000,
    });
    expect(state.request).toHaveBeenCalledWith("onboard.oauth.status", { sessionId: "boot.1.uuid" });
  });

  it("says this account stayed off when live polling finishes with only the account off", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: { status: "done", profileId: "github-copilot:octocat", login: "octocat", accountStayedOff: true },
    });
    render(<ProviderSignInCard system={{ data: pending }} />);
    await waitFor(
      () =>
        expect(screen.getByRole("status")).toHaveTextContent(
          "Signed in to GitHub as octocat. The sign-in was saved. This account stayed off.",
        ),
      { timeout: 6000 },
    );
  });

  it("says an ended or expired sign-in ended, in the runtime's words where it has them", () => {
    render(
      <ProviderSignInCard
        system={{ data: { signInId: "a", status: "denied", error: "The sign-in was declined on GitHub." } }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("The sign-in was declined on GitHub.");
    cleanup();
    render(<ProviderSignInCard system={{ data: { ...pending, expiresAt: Date.now() - 1 } }} />);
    expect(screen.queryByText("WDJB-MJHT")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("ended without an account");
  });

  it("draws nothing for an entry that names no sign-in", () => {
    const { container } = render(<ProviderSignInCard system={{ data: { status: "pending" } }} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the sign-in entry's lifecycle", () => {
  it("folds to its latest state", () => {
    const entry = (seq: number, data: Record<string, unknown>) => ({
      role: "user" as const,
      content: "[system] sign-in",
      transcriptSeqs: [seq],
      system: { type: "provider-sign-in", severity: "info" as const, data },
    });
    const output = convertToThreadMessages([
      entry(9_001, pending),
      entry(9_002, { signInId: "boot.1.uuid", status: "done", login: "octocat" }),
    ]);
    expect(output).toHaveLength(1);
    expect(output[0].metadata?.custom?.system).toMatchObject({
      type: "provider-sign-in",
      data: { status: "done", login: "octocat" },
    });
  });
});

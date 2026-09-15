import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ProviderAccountIssue } from "@/gateway/providerUsage";

const mocks = vi.hoisted(() => ({
  useProviderHealth: vi.fn(),
}));

// The alert may read provider health and nothing else. Any other jobsApi export
// it reached for would be undefined here and blow up the render, which is the
// point: it has no provider of its own to send, and a defaulted one would
// reconnect the wrong account (operator report, 2026-09-15).
vi.mock("@/gateway/jobsApi", () => ({
  useProviderHealth: mocks.useProviderHealth,
}));

import { DeadProviderAlert } from "@/components/dashboard/DeadProviderAlert";

function issue(overrides: Partial<ProviderAccountIssue>): ProviderAccountIssue {
  return {
    profileId: "anthropic:acct-1",
    provider: "anthropic",
    label: "FRANK",
    accountSubject: "Claude (FRANK)",
    credentialType: "oauth",
    source: "oauth_refresh",
    reason: "auth_permanent",
    severity: "error",
    title: "Signed out",
    message: "Reconnect this account.",
    ...overrides,
  } as ProviderAccountIssue;
}

function renderAlert() {
  return render(
    <MemoryRouter>
      <DeadProviderAlert />
    </MemoryRouter>,
  );
}

describe("DeadProviderAlert", () => {
  it("renders nothing while every account is healthy", () => {
    mocks.useProviderHealth.mockReturnValue({ data: { updatedAt: 1, issues: [] } });
    const { container } = renderAlert();
    expect(container).toBeEmptyDOMElement();
  });

  it("stays quiet for transient cooldowns", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: { updatedAt: 1, issues: [issue({ source: "cooldown", reason: "rate_limit" })] },
    });
    const { container } = renderAlert();
    expect(container).toBeEmptyDOMElement();
  });

  it("alerts on a terminal sign-out and links to the providers page", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: { updatedAt: 1, issues: [issue({})] },
    });
    renderAlert();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("A provider account is signed out")).toBeVisible();
    expect(screen.getByText(/Claude \(FRANK\)/)).toBeVisible();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/admin/providers");
  });

  it("names the provider and the account, not the profile id half", () => {
    // The report: "the panel just said 'default' cant login ... it was xai".
    mocks.useProviderHealth.mockReturnValue({
      data: {
        updatedAt: 1,
        issues: [
          issue({
            profileId: "xai:default",
            provider: "xai",
            label: "default",
            accountSubject: "xAI (default)",
            refreshReason: "the provider revoked it",
          }),
        ],
      },
    });
    renderAlert();
    const row = screen.getByRole("alert");
    expect(row).toHaveTextContent("xAI (default) can no longer refresh its sign-in: the provider revoked it.");
    expect(row).not.toHaveTextContent("xai:default");
  });

  it("issues no RPC, so it can never reconnect a defaulted provider", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
    mocks.useProviderHealth.mockReturnValue({
      data: {
        updatedAt: 1,
        issues: [issue({ profileId: "xai:default", provider: "xai", accountSubject: "xAI (default)" })],
      },
    });
    renderAlert();
    expect(fetchSpy).not.toHaveBeenCalled();
    // Its only action is the link, and the link carries no provider or profile
    // to get wrong: there is no button on this row to mis-target.
    expect(screen.queryByRole("button")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "/admin/providers");
    fetchSpy.mockRestore();
  });

  it("falls back to the account label rather than rendering undefined", () => {
    // The subject is composed runtime-side and the two ship from one commit, so
    // a missing one is a malformed payload -- which must still not reach the
    // operator as the word "undefined".
    mocks.useProviderHealth.mockReturnValue({
      data: {
        updatedAt: 1,
        issues: [issue({ accountSubject: undefined, label: "FRANK" })],
      },
    });
    renderAlert();
    expect(screen.getByRole("alert")).toHaveTextContent("FRANK can no longer refresh its sign-in.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("undefined");
  });

  it("sums several dead accounts into one row, without a reason it cannot pick", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: {
        updatedAt: 1,
        issues: [
          issue({ profileId: "anthropic:1", accountSubject: "Claude (FRANK)", refreshReason: "its sign-in expired" }),
          issue({ profileId: "anthropic:2", accountSubject: "Claude (D1)" }),
        ],
      },
    });
    renderAlert();
    expect(screen.getByText("2 provider accounts are signed out")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Claude (FRANK), Claude (D1) can no longer refresh their sign-ins.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("its sign-in expired");
  });
});

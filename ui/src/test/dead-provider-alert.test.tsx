import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ProviderAccountIssue } from "@/gateway/providerUsage";

const mocks = vi.hoisted(() => ({
  useProviderHealth: vi.fn(),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderHealth: mocks.useProviderHealth,
}));

import { DeadProviderAlert } from "@/components/dashboard/DeadProviderAlert";

function issue(overrides: Partial<ProviderAccountIssue>): ProviderAccountIssue {
  return {
    profileId: "anthropic:acct-1",
    provider: "anthropic",
    label: "FRANK",
    credentialType: "oauth",
    source: "oauth_refresh",
    reason: "auth_permanent",
    severity: "error",
    title: "Signed out",
    message: "Reconnect this account.",
    ...overrides,
  } as ProviderAccountIssue;
}

describe("DeadProviderAlert", () => {
  it("renders nothing while every account is healthy", () => {
    mocks.useProviderHealth.mockReturnValue({ data: { updatedAt: 1, issues: [] } });
    const { container } = render(
      <MemoryRouter>
        <DeadProviderAlert />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("stays quiet for transient cooldowns", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: { updatedAt: 1, issues: [issue({ source: "cooldown", reason: "rate_limit" })] },
    });
    const { container } = render(
      <MemoryRouter>
        <DeadProviderAlert />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("alerts on a terminal sign-out and links to the providers page", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: { updatedAt: 1, issues: [issue({})] },
    });
    render(
      <MemoryRouter>
        <DeadProviderAlert />
      </MemoryRouter>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("A provider account is signed out")).toBeVisible();
    expect(screen.getByText(/FRANK/)).toBeVisible();
    expect(screen.getByRole("link")).toHaveAttribute("href", "/admin/providers");
  });

  it("sums several dead accounts into one row", () => {
    mocks.useProviderHealth.mockReturnValue({
      data: {
        updatedAt: 1,
        issues: [
          issue({ profileId: "anthropic:1", label: "FRANK" }),
          issue({ profileId: "anthropic:2", label: "D1" }),
        ],
      },
    });
    render(
      <MemoryRouter>
        <DeadProviderAlert />
      </MemoryRouter>,
    );
    expect(screen.getByText("2 provider accounts are signed out")).toBeVisible();
    expect(screen.getByText(/FRANK, D1/)).toBeVisible();
  });
});

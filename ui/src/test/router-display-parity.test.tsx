/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: [] },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/components/ProviderLogo", () => ({
  ProviderLogo: (props: { providerId?: string }) => <span data-logo={props.providerId ?? ""} />,
}));

afterEach(() => {
  cleanup();
});

describe("ProviderDetailModal: router-derived display parity (T-1203 Part 2)", () => {
  it("renders ChatGPT naming, Account & Identifiers without stripped placeholders, and Arc connection copy for Codex router accounts", () => {
    const email = ["owner", "example.com"].join("@");
    const accountId = "5eed0006-7e57-4a66-8b0b-c0ffee000006";
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        profileId="openai-codex:via:cliproxy:a6"
        title="ChatGPT"
        customName="SENT"
        accountKind="subscription"
        viaLabel="CLIProxyAPI"
        catalogueLinks={{ status: "https://status.openai.com" }}
        account={{
          provider: "openai-codex",
          profileId: "openai-codex:via:cliproxy:a6",
          profileSource: "oauth",
          email,
          plan: "plus",
          planLabel: "ChatGPT Plus",
          accountId,
          fetchedAt: Date.parse("2026-12-03T10:00:00Z"),
          details: { planType: "plus" },
        }}
        planTier="ChatGPT Plus"
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("ChatGPT")).toBeInTheDocument();
    expect(within(dialog).getByText("About ChatGPT")).toBeInTheDocument();
    expect(within(dialog).getByText("What ChatGPT publishes about itself.")).toBeInTheDocument();
    expect(within(dialog).queryByText("Codex")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("About Codex")).not.toBeInTheDocument();

    expect(within(dialog).getByText("Account")).toBeInTheDocument();
    expect(within(dialog).getByText("Plan type")).toBeInTheDocument();
    expect(within(dialog).getByText("Plus")).toBeInTheDocument();
    expect(within(dialog).getByText("OAuth")).toBeInTheDocument();
    expect(within(dialog).queryByText("Email verified")).not.toBeInTheDocument();

    expect(within(dialog).getByText("Identifiers")).toBeInTheDocument();
    expect(within(dialog).getByText(accountId)).toBeInTheDocument();
    expect(within(dialog).queryByText("User ID")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Compute residency")).not.toBeInTheDocument();

    expect(within(dialog).getByText("How Arc reaches this account.")).toBeInTheDocument();
    expect(within(dialog).queryByText(/Player One/)).not.toBeInTheDocument();
  });

  it("renders Claude naming, full Account/Organisation/Billing/Identifiers sections, and Arc copy for Claude router accounts", () => {
    const email = ["claude", "example.com"].join("@");
    const accountUuid = "11111111-2222-3333-4444-555555555555";
    const orgUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        customName="Sam"
        accountKind="subscription"
        viaLabel="CLIProxyAPI"
        catalogueLinks={{ status: "https://status.claude.com" }}
        account={{
          provider: "anthropic",
          profileId: "anthropic:via:cliproxy:a1",
          profileSource: "oauth",
          email,
          name: "Sam Example",
          plan: "max",
          planLabel: "Claude Max 20x",
          orgName: "Example Org",
          rateTier: "default_claude_max_20x",
          accountId: accountUuid,
          fetchedAt: Date.parse("2026-12-03T10:00:00Z"),
          details: {
            createdAt: "2025-03-01T00:00:00Z",
            organizationType: "claude_max",
            billingType: "stripe_subscription",
            subscriptionStatus: "active",
            hasExtraUsageEnabled: true,
            rateLimitTier: "default_claude_max_20x",
            organizationUuid: orgUuid,
            application: "Claude Web",
          },
        }}
        planTier="Claude Max 20x"
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Claude")).toBeInTheDocument();
    expect(within(dialog).getByText("About Claude")).toBeInTheDocument();
    expect(within(dialog).queryByText("Claude Code")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("About Claude Code")).not.toBeInTheDocument();

    expect(within(dialog).getByText("Sam Example")).toBeInTheDocument();
    expect(within(dialog).getByText("Example Org")).toBeInTheDocument();
    expect(within(dialog).getByText(orgUuid)).toBeInTheDocument();
    expect(within(dialog).getByText(accountUuid)).toBeInTheDocument();
    expect(within(dialog).getByText("default_claude_max_20x")).toBeInTheDocument();
    expect(within(dialog).getByText("Stripe Subscription")).toBeInTheDocument();
    expect(within(dialog).getByText("How Arc reaches this account.")).toBeInTheDocument();
    expect(within(dialog).queryByText("Other")).not.toBeInTheDocument();
  });

  it("renders Antigravity email, tier, and OAuth sign-in without empty Identifiers section", () => {
    const email = ["ag", "example.com"].join("@");
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="google-antigravity"
        profileId="google-antigravity:via:cliproxy:a2"
        title="Antigravity"
        customName="D1"
        accountKind="subscription"
        viaLabel="CLIProxyAPI"
        catalogueLinks={{ status: "https://aistudio.google.com/status" }}
        account={{
          provider: "google-antigravity",
          profileId: "google-antigravity:via:cliproxy:a2",
          profileSource: "oauth",
          email,
          planLabel: "Google AI Ultra",
          fetchedAt: Date.parse("2026-12-03T10:00:00Z"),
        }}
        planTier="Google AI Ultra"
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Antigravity")).toBeInTheDocument();
    expect(within(dialog).getByText("About Antigravity")).toBeInTheDocument();
    expect(within(dialog).getByText("Account")).toBeInTheDocument();
    expect(within(dialog).getByText("OAuth")).toBeInTheDocument();
    expect(within(dialog).queryByText("Identifiers")).not.toBeInTheDocument();
    expect(within(dialog).getByText("How Arc reaches this account.")).toBeInTheDocument();
  });

  it("renders Plan last read for a machine sign-in without an OAuth account record", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="google-antigravity"
        profileId="google-antigravity:node-1"
        title="Google Antigravity"
        account={null}
        planTier="Antigravity Starter Quota"
        planObservedAt={Date.parse("2026-12-10T22:07:48Z")}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Antigravity Starter Quota")).toBeInTheDocument();
    const lastRead = dialog.querySelector("[data-plan-last-read]");
    expect(lastRead).not.toBeNull();
    expect(lastRead).toHaveTextContent(/^Plan last read /);
  });
});

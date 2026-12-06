/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccountActionBar } from "@/components/provider-detail/AccountActionBar";
import { AccountStatusBadge } from "@/components/provider-detail/account-status-badge";
import { vendorAppealHref } from "@/lib/vendor-suspension";

/**
 * A vendor suspended an account (403 TOS_VIOLATION). The account window must say the
 * provider suspended it and link Google's appeal page, and must not offer a reconnect or a cooldown clear that
 * cannot help.
 */

const APPEAL = "https://antigravity.google.com/appeal";

afterEach(() => cleanup());

describe("vendor suspension in the account window", () => {
  it("shows Suspended by provider ahead of the router's own switch-off", () => {
    render(
      <AccountStatusBadge
        profileId="google-antigravity:via:cliproxy:a8"
        suspendedByProvider={{ appealUrl: APPEAL }}
        providerName="Google Antigravity"
        routerSwitchedOff
        cooldown={{ reason: "suspended", until: Date.now() + 3_600_000 }}
        formatRemaining={() => "1h"}
      />,
    );
    const pill = screen.getByText("Suspended by provider");
    expect(pill.closest("[data-suspended-by-provider]")?.getAttribute("title")).toContain(
      "Google Antigravity suspended this account, so reconnecting will not help.",
    );
    expect(screen.queryByText("Disabled in CLIProxyAPI")).toBeNull();
    expect(screen.queryByText(/Cooling/)).toBeNull();
  });

  it("offers the appeal link and neither Clear cooldown nor Sign in again when suspended and flagged signed out", () => {
    render(
      <AccountActionBar
        actions={{
          profileId: "google-antigravity:via:cliproxy:a8",
          providerName: "Google Antigravity",
          accountName: "D2",
          managedInLabel: "CLIProxyAPI",
          suspendedByProvider: { appealUrl: APPEAL },
          signedOut: true,
          onSignInAgain: () => {},
          cooldownDescription: "Cooling for 5 hours",
          onClearCooldown: () => {},
        }}
      />,
    );
    const link = screen.getByRole("link", { name: /Appeal with Google Antigravity/ });
    expect(link.getAttribute("href")).toBe(APPEAL);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryByRole("button", { name: /Clear cooldown/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Sign in again/ })).toBeNull();
    expect(screen.getByText(/reconnecting will not help/)).toBeTruthy();
    // Mai, 6 Dec 11:20: name the existing way out for an owner who will not appeal; no new button.
    expect(screen.getByText("Not appealing? Remove it in CLIProxyAPI so it stops showing here.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("keeps the notice but renders no link for a non-https appeal value", () => {
    render(
      <AccountActionBar
        actions={{
          profileId: "google-antigravity:via:cliproxy:a8",
          providerName: "Google Antigravity",
          accountName: "D2",
          suspendedByProvider: { appealUrl: "javascript:alert(1)" },
        }}
      />,
    );
    expect(screen.getByText(/reconnecting will not help/)).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("only ever links plain https URLs", () => {
    expect(vendorAppealHref({ appealUrl: APPEAL })).toBe(APPEAL);
    expect(vendorAppealHref({ appealUrl: "javascript:alert(1)" })).toBeUndefined();
    expect(vendorAppealHref({ appealUrl: "http://antigravity.google.com/appeal" })).toBeUndefined();
    expect(vendorAppealHref({ appealUrl: "https://u:p@antigravity.google.com/appeal" })).toBeUndefined(); // secret-scan-ok: fake userinfo the guard must refuse
    expect(vendorAppealHref({})).toBeUndefined();
    expect(vendorAppealHref(null)).toBeUndefined();
  });
});

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PlayerOneLoginMark,
  LoginLogo,
  resetTenantLogoCache,
  useTenantLogo,
} from "@/components/setup/LoginLogo";

// The sign-in screen shows the tenant's display logo when one is set, with the
// small 1P app icon below the panel description; otherwise it shows the
// Player One wordmark in the top slot. Both arrive pre-auth, from the
// unauthenticated /__branding__/settings.json echo.

function Harness() {
  const [tenantLogo, dropTenantLogo] = useTenantLogo();
  return (
    <>
      <LoginLogo className="h-7" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />
      {tenantLogo && <PlayerOneLoginMark className="h-4" />}
    </>
  );
}

function stubSettings(settings: unknown, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok, json: async () => ({ settings }) })),
  );
}

beforeEach(() => {
  resetTenantLogoCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LoginLogo", () => {
  it("shows the tenant logo on top and the small app icon, not the wordmark, when a logo is set", async () => {
    stubSettings({ hasSiteLogo: true, siteName: "Acme", updatedAt: 42 });
    render(<Harness />);

    const tenant = await screen.findByRole("img", { name: "Acme" });
    expect(tenant).toHaveAttribute("src", "/__branding__/logo.png?v=42");
    expect(tenant).toHaveClass("h-7");

    // At 16px the wordmark's 1P.DEV line cannot be read, so this slot is the
    // approved logomark, in the light colourway that reads on the navy surface.
    const mark = screen.getByRole("img", { name: "Player One" });
    expect(mark).toHaveAttribute("src", "/1p-logomark-light.png");
    expect(mark).toHaveClass("h-4");
    expect(fetch).toHaveBeenCalledWith("/__branding__/settings.json", { cache: "no-store" });
  });

  it("shows only the light Player One wordmark when no logo is set", async () => {
    // logo.png serves generated initials when absent, so the flag is the truth.
    stubSettings({ hasSiteLogo: false, siteName: "Acme" });
    render(<Harness />);

    const wordmark = await screen.findByRole("img", { name: "Player One" });
    expect(wordmark).toHaveAttribute("src", "/1p-wordmark-light.png");
    expect(wordmark).toHaveClass("h-7");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("on the plain themed page shows the navy and cream wordmarks, never the light one that vanishes on a light page", async () => {
    stubSettings({ hasSiteLogo: false, siteName: "Acme" });
    function PageHarness() {
      const [tenantLogo, dropTenantLogo] = useTenantLogo();
      return <LoginLogo onPage className="h-12" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />;
    }
    const { container } = render(<PageHarness />);

    const navy = await screen.findByRole("img", { name: "Player One" });
    expect(navy).toHaveAttribute("src", "/1p-wordmark-navy.svg");
    expect(navy).toHaveClass("dark:hidden");
    const srcs = Array.from(container.querySelectorAll("img")).map((i) => i.getAttribute("src"));
    expect(srcs).toEqual(["/1p-wordmark-navy.svg", "/1p-wordmark-cream.svg"]);
  });

  it("falls back to the Player One wordmark when the branding echo is unreachable", async () => {
    stubSettings(null, false);
    render(<Harness />);

    expect(await screen.findByRole("img", { name: "Player One" })).toHaveClass("h-7");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("falls back to the Player One wordmark when the tenant logo fails to load", async () => {
    stubSettings({ hasSiteLogo: true, siteName: "Acme", updatedAt: 1 });
    render(<Harness />);

    const tenant = await screen.findByRole("img", { name: "Acme" });
    fireEvent.error(tenant);

    await waitFor(() => expect(screen.queryByRole("img", { name: "Acme" })).toBeNull());
    expect(screen.getByRole("img", { name: "Player One" })).toHaveClass("h-7");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("shares one fetch between the desktop and mobile marks", async () => {
    stubSettings({ hasSiteLogo: true, siteName: "Acme", updatedAt: 1 });
    render(
      <>
        <Harness />
        <Harness />
      </>,
    );

    await waitFor(() => expect(screen.getAllByRole("img", { name: "Acme" })).toHaveLength(2));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EasyLoginMark,
  LoginLogo,
  resetTenantLogoCache,
  useTenantLogo,
} from "@/components/setup/LoginLogo";

// The sign-in screen shows the tenant's display logo when one is set, with the
// Easy wordmark stepped down below the panel description; otherwise it shows
// the Easy wordmark in the top slot. Both arrive pre-auth, from the
// unauthenticated /__branding__/settings.json echo.

function Harness() {
  const [tenantLogo, dropTenantLogo] = useTenantLogo();
  return (
    <>
      <LoginLogo className="h-7" tenantLogo={tenantLogo} onTenantLogoError={dropTenantLogo} />
      {tenantLogo && <EasyLoginMark className="h-4" />}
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
  it("shows the tenant logo on top and a small Easy wordmark when a logo is set", async () => {
    stubSettings({ hasSiteLogo: true, siteName: "Acme", updatedAt: 42 });
    render(<Harness />);

    const tenant = await screen.findByRole("img", { name: "Acme" });
    expect(tenant).toHaveAttribute("src", "/__branding__/logo.png?v=42");
    expect(tenant).toHaveClass("h-7");

    const easy = screen.getByRole("img", { name: "easy" });
    expect(easy).toHaveAttribute("src", "/easy-wordmark-white.png");
    expect(easy).toHaveClass("h-4");
    expect(fetch).toHaveBeenCalledWith("/__branding__/settings.json", { cache: "no-store" });
  });

  it("shows only the white Easy wordmark when no logo is set", async () => {
    // logo.png serves generated initials when absent, so the flag is the truth.
    stubSettings({ hasSiteLogo: false, siteName: "Acme" });
    render(<Harness />);

    const easy = await screen.findByRole("img", { name: "easy" });
    expect(easy).toHaveAttribute("src", "/easy-wordmark-white.png");
    expect(easy).toHaveClass("h-7");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("falls back to the Easy wordmark when the branding echo is unreachable", async () => {
    stubSettings(null, false);
    render(<Harness />);

    expect(await screen.findByRole("img", { name: "easy" })).toHaveClass("h-7");
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });

  it("falls back to the Easy wordmark when the tenant logo fails to load", async () => {
    stubSettings({ hasSiteLogo: true, siteName: "Acme", updatedAt: 1 });
    render(<Harness />);

    const tenant = await screen.findByRole("img", { name: "Acme" });
    fireEvent.error(tenant);

    await waitFor(() => expect(screen.queryByRole("img", { name: "Acme" })).toBeNull());
    expect(screen.getByRole("img", { name: "easy" })).toHaveClass("h-7");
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

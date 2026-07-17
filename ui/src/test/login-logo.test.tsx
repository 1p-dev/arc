import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginLogo } from "@/components/setup/LoginLogo";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        settings: {
          siteName: "Acme",
          hasSiteLogo: true,
          updatedAt: 42,
        },
      }),
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LoginLogo", () => {
  it("renders a hosted site logo without assuming a square crop", async () => {
    render(<LoginLogo className="h-7" />);

    const logo = await screen.findByRole("img", { name: "Acme" });
    expect(logo).toHaveAttribute("src", "/__branding__/logo.png?v=42");
    expect(logo).toHaveClass("object-contain");
    expect(logo).not.toHaveClass("rounded-lg");
  });

  it("uses the seamless login-only mark when a hosted logo fails", async () => {
    render(<LoginLogo className="h-7" fallbackClassName="h-7 fallback-mark" />);

    fireEvent.error(await screen.findByRole("img", { name: "Acme" }));

    const fallback = screen.getByRole("img", { name: "easy" });
    expect(fallback).toHaveAttribute("src", "/easy-login-logo.png");
    expect(fallback).toHaveClass("fallback-mark");
    expect(fallback).not.toHaveClass("bg-white");
    expect(fallback).not.toHaveClass("rounded-md");
  });
});

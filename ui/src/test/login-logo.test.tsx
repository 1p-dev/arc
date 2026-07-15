import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginLogo } from "@/components/setup/LoginLogo";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({
      settings: {
        siteName: "Acme",
        hasSiteLogo: true,
        updatedAt: 42,
      },
    }),
  })));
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
});

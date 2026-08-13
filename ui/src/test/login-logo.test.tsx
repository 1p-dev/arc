import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginLogo } from "@/components/setup/LoginLogo";

// The sign-in screen is Easy's, not the tenant's: it always shows the Easy
// wordmark, in the white colourway because it sits on the dark slate brand
// surface. A tenant logo is never consulted, so there is no pre-auth branding
// fetch to make either -- the stub is here only to prove none happens.
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LoginLogo", () => {
  it("always renders the white Easy wordmark", () => {
    render(<LoginLogo className="h-7" />);

    const logo = screen.getByRole("img", { name: "easy" });
    expect(logo).toHaveAttribute("src", "/easy-wordmark-white.png");
    expect(logo).toHaveClass("h-7");
  });

  it("never reads tenant branding, so the sign-in screen makes no pre-auth fetch", () => {
    render(<LoginLogo className="h-7" />);

    expect(fetch).not.toHaveBeenCalled();
    // The dark colourway is #1F272E, the exact value of the surface it would
    // sit on, so it must never be the one the sign-in screen reaches for.
    expect(screen.getByRole("img", { name: "easy" }))
      .not.toHaveAttribute("src", "/easy-wordmark.png");
  });
});

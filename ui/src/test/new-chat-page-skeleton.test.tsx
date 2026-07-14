/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { NewChatPageSkeleton } from "@/components/chat-home/NewChatPageSkeleton";

afterEach(cleanup);

describe("new chat page skeleton", () => {
  it("matches the landing components while leaving the hero copy blank", () => {
    const { container } = render(<NewChatPageSkeleton />);

    expect(screen.getByRole("status", { name: "Loading new chat" })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="agent-card"]')).toHaveLength(3);
    expect(container.querySelector('[data-skeleton="composer"]')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-skeleton="prompt-card"]')).toHaveLength(3);
    expect(container.querySelector('[data-skeleton="mobile-quick-actions"]')).toHaveClass("md:hidden");
    expect(container.querySelector('[data-skeleton="prompt-carousel"]')).toHaveClass("hidden", "md:block");

    const heroReservation = container.querySelector('[data-layout-reservation="hero-copy"]');
    expect(heroReservation).toBeInTheDocument();
    expect(heroReservation).not.toHaveClass("animate-pulse");
    expect(container.querySelector('[data-skeleton="hero-copy"]')).not.toBeInTheDocument();
  });

  it("preserves the main first-paint geometry", () => {
    const { container } = render(<NewChatPageSkeleton />);

    expect(container.querySelector('[data-skeleton="agent-strip"]')).toHaveClass(
      "max-w-[795px]",
      "min-h-[56px]",
    );
    expect(container.querySelector('[data-skeleton="composer"]')).toHaveClass("md:max-w-[795px]");
    const composerShell = container.querySelector('[data-skeleton="composer-shell"]');
    expect(composerShell).toHaveClass(
      "md:min-h-[118px]",
      "md:rounded-[40px]",
    );
    expect(composerShell?.querySelector('[data-skeleton="composer-avatar"]')).toBeInTheDocument();
    expect(composerShell?.querySelectorAll('[data-skeleton="composer-action"]')).toHaveLength(2);
    expect(container.querySelector('[data-skeleton="composer-model"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-skeleton="composer-effort"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-skeleton="prompt-carousel"]')?.firstElementChild?.firstElementChild).toHaveClass(
      "h-[72px]",
    );
  });
});
